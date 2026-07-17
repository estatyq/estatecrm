import { query } from './db.js';

const normalizeText = (value) => String(value ?? '').trim();

const normalizeStringList = (value) => {
    if (!Array.isArray(value)) return [];
    return Array.from(new Set(value.map((item) => normalizeText(item)).filter(Boolean)));
};

const REALTOR_LIMIT_KEYS = [
    'max_agents',
    'max_crm_properties',
    'max_published_properties',
    'max_logo_size_bytes',
    'max_banner_size_bytes',
];

const normalizeNonNegativeInt = (value) => {
    const n = Number.parseInt(String(value ?? ''), 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
};

const normalizePlanCapabilities = (value) => {
    const raw = (value && typeof value === 'object' && !Array.isArray(value)) ? value : {};
    const out = {
        allowCustomQuestion: Boolean(raw.allowCustomQuestion ?? raw.allow_custom_question),
        allowRealtorWhiteLabel: Boolean(raw.allowRealtorWhiteLabel ?? raw.allow_realtor_white_label),
    };
    // Preserve Realtor_Plan resource limits (Req 1.1, 12.1, 15.8) when present.
    for (const key of REALTOR_LIMIT_KEYS) {
        if (key in raw) {
            out[key] = normalizeNonNegativeInt(raw[key]);
        }
    }
    return out;
};

const normalizePeriodUnit = (value) => {
    const unit = normalizeText(value).toLowerCase();
    if (unit === 'year') return 'year';
    if (unit === 'month') return 'month';
    return 'days';
};

const normalizePeriodCount = (value) => {
    const count = Number.parseInt(String(value ?? ''), 10);
    return Number.isFinite(count) && count > 0 ? count : 1;
};

const normalizeProductType = (value) => {
    const type = normalizeText(value).toLowerCase();
    if (type === 'option' || type === 'one_off' || type === 'one-off') return 'option';
    return 'subscription';
};

const computePeriodDays = (periodCount, periodUnit, fallbackDays = 30) => {
    const count = normalizePeriodCount(periodCount);
    const unit = normalizePeriodUnit(periodUnit);
    if (unit === 'year') return count * 365;
    if (unit === 'month') return count * 30;
    const fallback = Number.parseInt(String(fallbackDays ?? ''), 10);
    if (Number.isFinite(fallback) && fallback > 0) return fallback;
    return count;
};

const mapPlanRow = (row) => {
    const periodUnit = normalizePeriodUnit(row?.period_unit);
    const periodCount = normalizePeriodCount(row?.period_count);
    const periodDays = computePeriodDays(periodCount, periodUnit, row?.period_days);
    const featureSections = normalizeStringList(row?.feature_sections);
    const capabilities = normalizePlanCapabilities(row?.capabilities);
    return {
        id: normalizeText(row?.id),
        code: normalizeText(row?.code),
        title: normalizeText(row?.title) || normalizeText(row?.code),
        description: normalizeText(row?.description),
        price: Number(row?.price) || 0,
        periodCount,
        periodUnit,
        periodDays,
        productType: normalizeProductType(row?.product_type),
        featureSections,
        features: featureSections,
        capabilities,
        allowCustomQuestion: Boolean(capabilities.allowCustomQuestion),
        allowRealtorWhiteLabel: Boolean(capabilities.allowRealtorWhiteLabel),
    };
};

const DEFAULT_PLANS = [
    {
        id: 'plan_basic',
        code: 'basic',
        title: 'Базова підписка',
        description: 'Швидкий доступ до основних можливостей сервісу для самостійного пошуку.',
        price: 0,
        periodCount: 7,
        periodUnit: 'days',
        featureSections: ['Доступ до контактів авторів оголошень', 'Підтримка в Telegram'],
    },
    {
        id: 'plan_pro',
        code: 'pro',
        title: 'Професійна підписка',
        description: 'Повний доступ до контактів та пріоритетна підтримка для активного пошуку житла.',
        price: 199,
        periodCount: 1,
        periodUnit: 'month',
        featureSections: ['Усі можливості Basic', 'Пріоритетні контакти', 'Преміум підтримка'],
    },
];

// Realtor White-Label plan seed (Req 1.1, 12.1, 15.8).
// Resource limits live inside `capabilities` as JSONB keys because the `plans` table
// has no dedicated columns for them — keeps the schema backward compatible with
// the existing `basic`/`pro` plans while satisfying the realtor defaults.
export const REALTOR_PLAN_CODE = 'realtor';

export const REALTOR_PLAN_DEFAULT_LIMITS = Object.freeze({
    max_agents: 5,
    max_crm_properties: 1000,
    max_published_properties: 200,
    max_logo_size_bytes: 2097152,
    max_banner_size_bytes: 4194304,
});

const REALTOR_PLAN_SEED = {
    id: 'plan_realtor',
    code: REALTOR_PLAN_CODE,
    title: 'Ріелтор White-Label',
    description: 'Тенант-середовище з брендованим піддоменом, ізольованою CRM агентства та керуванням агентами.',
    price: 500,
    periodCount: 1,
    periodUnit: 'month',
    featureSections: [
        'Брендований піддомен {slug}.mapest.app',
        'Ізольована CRM для агентства',
        'До 5 агентів',
        'До 1000 об’єктів CRM',
        'До 200 опублікованих об’єктів',
        'Опціональний власний Telegram-бот',
    ],
    capabilities: {
        allowRealtorWhiteLabel: true,
        ...REALTOR_PLAN_DEFAULT_LIMITS,
    },
};

export const ensurePlansTable = async () => {
    await query(`
        CREATE TABLE IF NOT EXISTS plans (
            code TEXT PRIMARY KEY,
            id TEXT UNIQUE,
            title TEXT,
            description TEXT,
            price INTEGER NOT NULL DEFAULT 0,
            period_days INTEGER NOT NULL DEFAULT 30,
            period_count INTEGER NOT NULL DEFAULT 1,
            period_unit TEXT NOT NULL DEFAULT 'days',
            product_type TEXT NOT NULL DEFAULT 'subscription',
            feature_sections JSONB NOT NULL DEFAULT '[]'::jsonb,
            features JSONB NOT NULL DEFAULT '[]'::jsonb,
            capabilities JSONB NOT NULL DEFAULT '{}'::jsonb
        );
    `);
    await query(`ALTER TABLE plans ADD COLUMN IF NOT EXISTS id TEXT`);
    await query(`ALTER TABLE plans ADD COLUMN IF NOT EXISTS title TEXT`);
    await query(`ALTER TABLE plans ADD COLUMN IF NOT EXISTS description TEXT`);
    await query(`ALTER TABLE plans ADD COLUMN IF NOT EXISTS period_count INTEGER NOT NULL DEFAULT 1`);
    await query(`ALTER TABLE plans ADD COLUMN IF NOT EXISTS period_unit TEXT NOT NULL DEFAULT 'days'`);
    await query(`ALTER TABLE plans ADD COLUMN IF NOT EXISTS product_type TEXT NOT NULL DEFAULT 'subscription'`);
    await query(`ALTER TABLE plans ADD COLUMN IF NOT EXISTS feature_sections JSONB NOT NULL DEFAULT '[]'::jsonb`);
    await query(`ALTER TABLE plans ADD COLUMN IF NOT EXISTS capabilities JSONB NOT NULL DEFAULT '{}'::jsonb`);
    await query(`UPDATE plans SET id = CONCAT('plan_', code) WHERE COALESCE(id, '') = ''`);
    await query(`UPDATE plans SET title = code WHERE COALESCE(title, '') = ''`);
    await query(`UPDATE plans SET description = '' WHERE description IS NULL`);
    await query(`UPDATE plans SET period_count = CASE WHEN COALESCE(period_count, 0) > 0 THEN period_count ELSE GREATEST(COALESCE(period_days, 0), 1) END`);
    await query(`UPDATE plans SET period_unit = CASE WHEN COALESCE(period_unit, '') <> '' THEN period_unit ELSE 'days' END`);
    await query(`UPDATE plans SET product_type = 'subscription' WHERE COALESCE(product_type, '') = ''`);
    await query(`UPDATE plans SET feature_sections = features WHERE feature_sections IS NULL OR feature_sections = 'null'::jsonb OR jsonb_typeof(feature_sections) <> 'array'`);
    await query(`UPDATE plans SET capabilities = '{}'::jsonb WHERE capabilities IS NULL OR jsonb_typeof(capabilities) <> 'object'`);
};

export const seedPlansIfEmpty = async () => {
    const res = await query(`SELECT COUNT(*)::int AS count FROM plans;`, []);
    const count = res?.rows?.[0]?.count || 0;
    if (count > 0) return;
    for (const p of DEFAULT_PLANS) {
        await query(
            `
            INSERT INTO plans(id, code, title, description, price, period_days, period_count, period_unit, product_type, feature_sections, features, capabilities)
            VALUES($1, $2, $3, $4, $5, $6, $7, $8, 'subscription', $9::jsonb, $10::jsonb, $11::jsonb)
            ON CONFLICT (code) DO NOTHING;
            `,
            [
                p.id,
                p.code,
                p.title,
                p.description,
                Number(p.price) || 0,
                computePeriodDays(p.periodCount, p.periodUnit, p.periodDays),
                normalizePeriodCount(p.periodCount),
                normalizePeriodUnit(p.periodUnit),
                JSON.stringify(p.featureSections || []),
                JSON.stringify(p.featureSections || []),
                JSON.stringify(normalizePlanCapabilities(p.capabilities)),
            ]
        );
    }
};

export const listPlans = async (filters = {}) => {
    const params = [];
    let where = '';
    if (filters?.productType) {
        params.push(normalizeProductType(filters.productType));
        where = `WHERE product_type = $${params.length}`;
    }
    const res = await query(
        `
        SELECT id, code, title, description, price, period_days, period_count, period_unit, product_type, feature_sections, features, capabilities
        FROM plans
        ${where}
        ORDER BY CASE WHEN product_type = 'subscription' THEN 0 ELSE 1 END, price ASC;
        `,
        params
    );
    return (res?.rows || []).map(mapPlanRow);
};

export const getPlanByCode = async (code) => {
    if (!code) return null;
    const res = await query(
        `
        SELECT id, code, title, description, price, period_days, period_count, period_unit, product_type, feature_sections, features, capabilities
        FROM plans
        WHERE code = $1;
        `,
        [String(code)]
    );
    const row = res?.rows?.[0];
    if (!row) return null;
    return mapPlanRow(row);
};

export const createPlan = async ({ id, code, title, description, price, periodDays, periodCount, periodUnit, productType, product_type, featureSections, features, capabilities, allowCustomQuestion }) => {
    if (!code) return null;
    const finalId = normalizeText(id) || `plan_${normalizeText(code).toLowerCase()}`;
    const finalTitle = normalizeText(title) || normalizeText(code);
    const finalDescription = normalizeText(description);
    const finalPeriodUnit = normalizePeriodUnit(periodUnit);
    const finalPeriodCount = normalizePeriodCount(periodCount);
    const finalProductType = normalizeProductType(productType ?? product_type);
    const finalFeatureSections = normalizeStringList(featureSections ?? features);
    const finalCapabilities = normalizePlanCapabilities({ ...(capabilities || {}), allowCustomQuestion });
    const finalPeriodDays = computePeriodDays(finalPeriodCount, finalPeriodUnit, periodDays);
    const res = await query(
        `
        INSERT INTO plans(id, code, title, description, price, period_days, period_count, period_unit, product_type, feature_sections, features, capabilities)
        VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb)
        RETURNING id, code, title, description, price, period_days, period_count, period_unit, product_type, feature_sections, features, capabilities;
        `,
        [
            finalId,
            normalizeText(code),
            finalTitle,
            finalDescription,
            Number(price) || 0,
            finalPeriodDays,
            finalPeriodCount,
            finalPeriodUnit,
            finalProductType,
            JSON.stringify(finalFeatureSections),
            JSON.stringify(finalFeatureSections),
            JSON.stringify(finalCapabilities),
        ]
    );
    const row = res?.rows?.[0];
    if (!row) return null;
    return mapPlanRow(row);
};

export const updatePlan = async ({ code, title, description, price, periodDays, periodCount, periodUnit, productType, product_type, featureSections, features, capabilities, allowCustomQuestion }) => {
    if (!code) return null;
    const finalTitle = normalizeText(title) || normalizeText(code);
    const finalDescription = normalizeText(description);
    const finalPeriodUnit = normalizePeriodUnit(periodUnit);
    const finalPeriodCount = normalizePeriodCount(periodCount);
    const finalProductType = normalizeProductType(productType ?? product_type);
    const finalFeatureSections = normalizeStringList(featureSections ?? features);
    const finalCapabilities = normalizePlanCapabilities({ ...(capabilities || {}), allowCustomQuestion });
    const finalPeriodDays = computePeriodDays(finalPeriodCount, finalPeriodUnit, periodDays);
    const res = await query(
        `
        UPDATE plans
        SET title = $2,
            description = $3,
            price = $4,
            period_days = $5,
            period_count = $6,
            period_unit = $7,
            product_type = $8,
            feature_sections = $9::jsonb,
            features = $10::jsonb,
            capabilities = $11::jsonb
        WHERE code = $1
        RETURNING id, code, title, description, price, period_days, period_count, period_unit, product_type, feature_sections, features, capabilities;
        `,
        [
            normalizeText(code),
            finalTitle,
            finalDescription,
            Number(price) || 0,
            finalPeriodDays,
            finalPeriodCount,
            finalPeriodUnit,
            finalProductType,
            JSON.stringify(finalFeatureSections),
            JSON.stringify(finalFeatureSections),
            JSON.stringify(finalCapabilities),
        ]
    );
    const row = res?.rows?.[0];
    if (!row) return null;
    return mapPlanRow(row);
};

export const deletePlan = async (code) => {
    if (!code) return null;
    const res = await query(
        `
        DELETE FROM plans
        WHERE code = $1
        RETURNING code;
        `,
        [String(code)]
    );
    return res?.rows?.[0] || null;
};

/**
 * Idempotently upserts the `realtor` plan with default resource limits.
 *
 * Behaviour:
 * - If the `realtor` plan row is missing, it is inserted with the full seed
 *   (title, description, feature sections, capabilities incl. limits).
 * - If the row exists, existing values are preserved — only the capabilities
 *   JSONB is merged with the realtor defaults on top of whatever the creator
 *   has configured via the admin UI (using the Postgres `||` JSONB merge
 *   operator). This ensures a creator-edited price/title survives a restart,
 *   while missing limit keys are backfilled on every boot.
 *
 * Callers: server bootstrap after `ensurePlansTable()` and `seedPlansIfEmpty()`.
 * (Wiring into `server/index.js` happens in task 28.2.)
 *
 * Implements Requirements 1.1 and 12.1.
 */
export const ensureRealtorPlanSeed = async () => {
    const p = REALTOR_PLAN_SEED;
    const finalPeriodUnit = normalizePeriodUnit(p.periodUnit);
    const finalPeriodCount = normalizePeriodCount(p.periodCount);
    const finalPeriodDays = computePeriodDays(finalPeriodCount, finalPeriodUnit);
    const finalFeatureSections = normalizeStringList(p.featureSections);
    const finalCapabilities = normalizePlanCapabilities(p.capabilities);
    await query(
        `
        INSERT INTO plans(id, code, title, description, price, period_days, period_count, period_unit, product_type, feature_sections, features, capabilities)
        VALUES($1, $2, $3, $4, $5, $6, $7, $8, 'subscription', $9::jsonb, $10::jsonb, $11::jsonb)
        ON CONFLICT (code) DO UPDATE SET
            capabilities = EXCLUDED.capabilities || plans.capabilities;
        `,
        [
            p.id,
            p.code,
            p.title,
            p.description,
            Number(p.price) || 0,
            finalPeriodDays,
            finalPeriodCount,
            finalPeriodUnit,
            JSON.stringify(finalFeatureSections),
            JSON.stringify(finalFeatureSections),
            JSON.stringify(finalCapabilities),
        ]
    );
    return getPlanByCode(p.code);
};
