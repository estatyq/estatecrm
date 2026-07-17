import { query } from './db.js';
import { getTenantOptionsState } from './tenantOptions.js';

/**
 * External sources module (White_Label_System, Phase 1).
 *
 * Реалізує роботу CRM-вкладки «Зовнішні джерела» — перегляд Shared_Catalog
 * (XML-фіди, OLX, DomRia) всередині тенантного CRM з опціональним
 * імпортом об'єктів у власну базу тенанта. Модуль є опціональним
 * (див. Requirement 17: `external_sources` у `tenant_options_catalog`) і
 * повністю заблокований для тенантів, які її не активували (Req 7.5).
 *
 * Ключова інваріанта (Req 7.2): модуль SHALL користуватися **вже зібраною
 * БД Mapest** — читає з тих самих таблиць, що й публічний каталог
 * `/api/properties` (а саме `properties` — уніфікований стор, куди
 * попадають XML/OLX/DomRia після синхронізації + окрема `dimria_properties`
 * для сирих DomRia-фідів; див. `server/sync.js`, `server/dimriaSync.js`).
 * Жодних зовнішніх HTTP-викликів до OLX/DomRia/XML тут бути не повинно.
 *
 * Public surface (цей файл, задачі 20.1, 20.2, 20.3):
 *   - `OptionNotActiveError`                — доменна помилка для
 *     option-gate; роут-шар (задача 20.4) перетворює її на HTTP 402
 *     `option_not_active`.
 *   - `ensureExternalSourcesOptionActive(tenantId)` — guard, який
 *     спільний для всіх операцій модуля (list/import/sync); винесено
 *     окремо, щоб 20.2/20.3 використали ту саму перевірку без копіпасту.
 *   - `listShared({tenantId, filters, limit, offset})` — сторінкований
 *     readonly-перегляд Shared_Catalog з фільтрами, які пропускає UI
 *     (transaction, type, rooms, price_min/max, city, district). Жодної
 *     записувальної дії.
 *   - `importOne(tenantId, {source, externalId}, actor)` — копіює одну
 *     позицію зі Shared_Catalog у `crm_properties` тенанта зі статусом
 *     `draft`; дедуплікація за `(tenant_id, imported_from, external_id)`.
 *   - `syncFromSource(tenantId, crmPropertyId)` — оновлює `price`,
 *     `currency`, `description`, `images` у вже імпортованому
 *     `crm_properties` рядку з поточного стану Shared_Catalog, зберігаючи
 *     локальні правки (`status`, `notes`, `assigned_to`, `owner_client_id`,
 *     `publish_to_tenant_site`, `publish_to_shared_catalog_no_fee`).
 *
 * TODO (задача 20.4): монтування ендпоінтів у `tenantRoutes.js`.
 *
 * _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5, 7.7, 7.8_
 */

// ---------------------------------------------------------------------------
// Option gate — shared by list/import/sync (task 20.1 / 20.2 / 20.3 / 20.4)
// ---------------------------------------------------------------------------

/**
 * Domain error thrown when any external-sources operation is attempted
 * for a tenant whose `external_sources` option is not enabled. The HTTP
 * route layer (task 20.4) MUST translate this into HTTP 402 with
 * `{error: 'option_not_active'}` per Req 7.5.
 *
 * Kept as a named class (rather than a plain `Error`) so handlers can
 * `instanceof`-check without string-comparing `.message`, matching the
 * `TenantIsolationError` convention already used in `server/crm.js`.
 */
export class OptionNotActiveError extends Error {
    constructor(optionCode = 'external_sources') {
        super('option_not_active');
        this.name = 'OptionNotActiveError';
        this.code = 'option_not_active';
        this.option = optionCode;
    }
}

/**
 * Guard: вимагає активну опцію `external_sources` у тенанта.
 *
 * Використовує `getTenantOptionsState` (task 8.1, `server/tenantOptions.js`),
 * який повертає LEFT JOIN каталогу з per-tenant станом. Якщо тенант
 * ніколи не торкався опції — у відповіді є рядок з `enabled=false`, тож
 * перевірка зводиться до пошуку рядка `code === 'external_sources'`
 * і порівняння `enabled === true`. `enabled_by_plan` (Pro/Ultra) також
 * повертає `enabled=true`, що відповідає очікуванню: пакет увімкнув
 * опцію автоматично (Req 21.2).
 *
 * Відсутність тенанта або самої опції у каталозі призводить до кидання
 * `OptionNotActiveError` — це свідома поведінка: для консьюмера модуля
 * обидва випадки означають «ця функціональність недоступна», і
 * деталізація тут була б витоком існування тенанта/каталогу (Req 4.4).
 *
 * @param {number|string} tenantId
 * @returns {Promise<void>}
 * @throws {OptionNotActiveError} коли опція не активна для цього тенанта.
 *
 * _Requirements: 7.5_
 */
export const ensureExternalSourcesOptionActive = async (tenantId) => {
    const rows = await getTenantOptionsState(tenantId);
    const row = Array.isArray(rows) ? rows.find((r) => r.code === 'external_sources') : null;
    if (!row || row.enabled !== true) {
        throw new OptionNotActiveError('external_sources');
    }
};

// ---------------------------------------------------------------------------
// listShared — read-only Shared_Catalog view (task 20.1)
// ---------------------------------------------------------------------------

const HARD_MAX_LIMIT = 100;
const DEFAULT_LIMIT = 50;
const ALLOWED_SOURCES = new Set(['xml', 'olx', 'dimria']);

const toInt = (value, fallback, min, max) => {
    const n = Number.parseInt(String(value ?? ''), 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
};

const toPositiveNumberOrNull = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
};

/**
 * Визначає джерело рядка `properties` за правилом, яке вже використовує
 * `/api/properties` fast-path у `server/index.js`: прямий `source` (якщо
 * не пустий), далі префікс `external_id`, інакше — `xml` як дефолт.
 *
 * Для фільтра `filters.source` — повертаємо також ANT-SQL-матчер, щоб
 * інкапсулювати правило в одному місці.
 */
const deriveSourceFromRow = (row) => {
    const direct = String(row?.source || '').trim().toLowerCase();
    if (direct && ALLOWED_SOURCES.has(direct)) return direct;
    const ext = String(row?.external_id || '').toLowerCase();
    if (ext.startsWith('olx-')) return 'olx';
    if (ext.startsWith('dimria-')) return 'dimria';
    return 'xml';
};

/**
 * Маскує номер телефону для публічного перегляду: лишає перші 3 і
 * останні 2 цифри, решту замінює на `*`. Нецифрові символи (пробіли,
 * дужки, плюс) зберігаються — це дає впізнавану форму `+38 050 *** ** 12`.
 *
 * Для телефонів коротших за 5 цифр повертаємо повну маску — надто
 * мало інформації, щоб безпечно розкрити будь-які цифри.
 *
 * Для `null`/порожнього рядка — повертаємо `null` (роут-шар не
 * включатиме поле у відповідь, див. `JSON.stringify` behavior).
 */
const maskContactPhone = (value) => {
    if (value === null || value === undefined) return null;
    const raw = String(value).trim();
    if (!raw) return null;
    const digits = raw.replace(/\D/g, '');
    if (digits.length < 5) {
        return raw.replace(/\d/g, '*');
    }
    const keepHead = 3;
    const keepTail = 2;
    let seen = 0;
    const total = digits.length;
    let out = '';
    for (const ch of raw) {
        if (/\d/.test(ch)) {
            seen += 1;
            if (seen <= keepHead || seen > total - keepTail) out += ch;
            else out += '*';
        } else {
            out += ch;
        }
    }
    return out;
};

/**
 * Витягує URL на оригінал оголошення з `raw_data`. Різні джерела
 * (XML/OLX/DomRia) зберігають посилання під різними ключами — ми
 * пробуємо всі відомі варіанти у тому самому порядку, що й
 * `sanitizeItems` у `/api/properties`, щоб поведінка була
 * консистентною.
 */
const extractSourceLink = (rawData) => {
    if (!rawData || typeof rawData !== 'object') return null;
    const candidates = [
        rawData.url,
        rawData.link,
        rawData.source_url,
        rawData.sourceUrl,
        rawData.contact_url,
        rawData.contactUrl,
        rawData.offer_url,
        rawData['offer-url'],
    ];
    for (const c of candidates) {
        if (typeof c === 'string' && c.trim()) return c.trim();
    }
    return null;
};

/**
 * Першу наявну картинку з `image_url` або масиву `images` (може бути
 * JSONB-масивом, JSON-рядком, або TEXT-масивом — ми толеруємо усі
 * варіанти, щоб не падати на нестабільних рядках).
 */
const extractFirstImage = (row) => {
    const direct = row?.image_url;
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
    const images = row?.images;
    if (Array.isArray(images)) {
        for (const i of images) if (typeof i === 'string' && i.trim()) return i.trim();
        return null;
    }
    if (typeof images === 'string' && images.trim()) {
        try {
            const parsed = JSON.parse(images);
            if (Array.isArray(parsed)) {
                for (const i of parsed) if (typeof i === 'string' && i.trim()) return i.trim();
            }
        } catch {
            return images.trim();
        }
    }
    return null;
};

/**
 * Мапа SQL-рядка у формат, який UI чекає у картці Shared_Catalog
 * (task 20.1 тестова вимога у prompt). Поля `source` / `external_id`
 * дозволяють UI згодом викликати `POST /api/tenant/external/import`
 * без повторного запиту до БД.
 */
const mapRowToItem = (row) => ({
    source: deriveSourceFromRow(row),
    external_id: row.external_id || null,
    title: row.title || null,
    price: row.price === null || row.price === undefined ? null : Number(row.price),
    currency: row.currency || null,
    rooms: row.rooms === null || row.rooms === undefined ? null : Number(row.rooms),
    area: row.area === null || row.area === undefined ? null : Number(row.area),
    city: row.city || null,
    district: row.district || null,
    address: row.address || null,
    image: extractFirstImage(row),
    link: extractSourceLink(row.raw_data),
    contact_phone_masked: maskContactPhone(row.contact_phone),
});

/**
 * Readonly-перегляд Shared_Catalog для CRM-тенанта.
 *
 * **Gating** (Req 7.5): викликає `ensureExternalSourcesOptionActive`
 * ПЕРЕД будь-яким SELECT-запитом до БД. Тенанти без активної опції
 * `external_sources` отримують `OptionNotActiveError` → HTTP 402
 * на рівні роуту.
 *
 * **Джерело даних** (Req 7.2): читається виключно з локальної таблиці
 * `properties` — уніфікований стор, у який синхронізатори
 * (`server/sync.js`, `server/dimriaSync.js`, OLX-pipeline) складають
 * Shared_Catalog. Жодних зовнішніх API-викликів. Так само, як і у
 * публічному `/api/properties`, фільтруємо приховані рядки через
 * `hidden_until` (канонічна ознака модерованого скриття).
 *
 * **Фільтри** (Req 7.2 — UI query-string):
 *   - `transaction` (rent|sale) — case-insensitive match.
 *   - `type`        (apartment|room|house|…) — те саме.
 *   - `rooms`       — точне співпадіння; `>=5` трактуємо як «5+»
 *                     (поведінка Tenant_Site, Req 6).
 *   - `price_min`, `price_max` — числовий інтервал.
 *   - `city`, `district` — case-insensitive exact.
 *   - `source` (не обов'язково, але корисно для UI-табів xml/olx/dimria).
 *
 * **Пагінація**: `limit` hard-cap 100, default 50; `offset >= 0`.
 *
 * **Повернення**: `{items, total}` — `total` це `COUNT(*)` з тим самим
 * WHERE, щоб UI міг правильно малювати пейджер.
 *
 * @param {object} params
 * @param {number|string} params.tenantId — активний tenantId з
 *   `req.tenant`/`req.tenantAuth` (роут-шар 20.4). MUST NOT бути `null`
 *   для tenant-модуля.
 * @param {object} [params.filters]
 * @param {number} [params.limit=50]
 * @param {number} [params.offset=0]
 * @returns {Promise<{items: Array, total: number}>}
 * @throws {OptionNotActiveError} якщо опція `external_sources` вимкнена.
 *
 * _Requirements: 7.1, 7.2, 7.5 — task 20.1_
 */
export const listShared = async ({ tenantId, filters = {}, limit = DEFAULT_LIMIT, offset = 0 } = {}) => {
    await ensureExternalSourcesOptionActive(tenantId);

    const effectiveLimit = toInt(limit, DEFAULT_LIMIT, 1, HARD_MAX_LIMIT);
    const effectiveOffset = Math.max(0, toInt(offset, 0, 0, Number.MAX_SAFE_INTEGER));

    const where = ['(hidden_until IS NULL OR hidden_until < NOW())'];
    const params = [];
    let idx = 1;

    // Source filter — optional tab selector in UI. Internally maps to
    // the same rules used by `/api/properties` (direct `source` column
    // first, then `external_id` prefix). We express it as an OR-block
    // so that rows without `source` but with a canonical prefix are
    // still matched.
    const sourceRaw = typeof filters.source === 'string' ? filters.source.trim().toLowerCase() : '';
    if (sourceRaw && ALLOWED_SOURCES.has(sourceRaw)) {
        if (sourceRaw === 'olx') {
            where.push(`(LOWER(COALESCE(source, '')) = 'olx' OR external_id ILIKE 'olx-%')`);
        } else if (sourceRaw === 'dimria') {
            where.push(`(LOWER(COALESCE(source, '')) = 'dimria' OR external_id ILIKE 'dimria-%')`);
        } else {
            // xml — анти-префікс для інших відомих джерел
            where.push(`(LOWER(COALESCE(source, '')) = 'xml'
                OR (COALESCE(source, '') = '' AND (external_id IS NULL OR external_id !~* '^(olx|dimria)-')))`);
        }
    }

    const transactionRaw = typeof filters.transaction === 'string' ? filters.transaction.trim().toLowerCase() : '';
    if (transactionRaw) {
        params.push(transactionRaw);
        where.push(`LOWER(COALESCE(transaction, '')) = $${idx++}`);
    }

    const typeRaw = typeof filters.type === 'string' ? filters.type.trim().toLowerCase() : '';
    if (typeRaw) {
        params.push(typeRaw);
        where.push(`LOWER(COALESCE(type, '')) = $${idx++}`);
    }

    const roomsRaw = toPositiveNumberOrNull(filters.rooms);
    if (roomsRaw !== null) {
        params.push(roomsRaw);
        // «5+» поведінка узгоджена з Tenant_Site / Req 6 та існуючим UI.
        where.push(roomsRaw >= 5 ? `rooms >= $${idx++}` : `rooms = $${idx++}`);
    }

    const priceMin = toPositiveNumberOrNull(filters.price_min);
    if (priceMin !== null) {
        params.push(priceMin);
        where.push(`price >= $${idx++}`);
    }
    const priceMax = toPositiveNumberOrNull(filters.price_max);
    if (priceMax !== null) {
        params.push(priceMax);
        where.push(`price <= $${idx++}`);
    }

    const cityRaw = typeof filters.city === 'string' ? filters.city.trim() : '';
    if (cityRaw) {
        params.push(cityRaw.toLowerCase());
        where.push(`LOWER(COALESCE(city, '')) = $${idx++}`);
    }
    const districtRaw = typeof filters.district === 'string' ? filters.district.trim() : '';
    if (districtRaw) {
        params.push(districtRaw.toLowerCase());
        where.push(`LOWER(COALESCE(district, '')) = $${idx++}`);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    // Total first — without LIMIT/OFFSET — so UI can page properly.
    // Two queries are fine here: page sizes are small and this mirrors
    // the pattern used by `/site/api/catalog` (task 14.2).
    const countSql = `SELECT COUNT(*)::bigint AS total FROM properties ${whereSql}`;
    const listSql = `
        SELECT
            id,
            source,
            external_id,
            title,
            type,
            transaction,
            price,
            currency,
            rooms,
            area,
            city,
            district,
            address,
            image_url,
            images,
            contact_phone,
            raw_data,
            updated_at
        FROM properties
        ${whereSql}
        ORDER BY updated_at DESC NULLS LAST, id DESC
        LIMIT $${idx++} OFFSET $${idx++}
    `;
    const listParams = params.concat([effectiveLimit, effectiveOffset]);

    const [countRes, listRes] = await Promise.all([
        query(countSql, params),
        query(listSql, listParams),
    ]);

    const total = Number(countRes?.rows?.[0]?.total ?? 0) || 0;
    const items = (listRes?.rows || []).map(mapRowToItem);

    return { items, total };
};

// ---------------------------------------------------------------------------
// importOne — копіювання однієї позиції зі Shared_Catalog у CRM (task 20.2)
// ---------------------------------------------------------------------------

/**
 * Normalised `source` string used both для пошуку у `properties` та для
 * запису в `crm_properties.imported_from`. Дозволені значення збігаються
 * з CHECK-constraint `crm_properties_imported_from_chk`.
 */
const normalizeImportSource = (raw) => {
    const s = String(raw ?? '').trim().toLowerCase();
    if (!s) return null;
    return ALLOWED_SOURCES.has(s) ? s : null;
};

/**
 * Normalised `external_id` — лише trim, регістр НЕ змінюємо: у XML-фідах
 * ідентифікатори бувають mixed-case, і колонка `properties.external_id`
 * зберігається as-is (див. `server/sync.js`). Але порівняння з DB все
 * одно робимо case-insensitive через `LOWER(...)`, бо OLX/DomRia можуть
 * надходити з нормалізованими префіксами.
 */
const normalizeExternalId = (raw) => {
    if (raw === null || raw === undefined) return null;
    const s = String(raw).trim();
    return s || null;
};

/**
 * SQL-умова, що зіставляє рядок `properties` з наданим `(source, externalId)`
 * парою. Використовуємо те саме правило, що й `deriveSourceFromRow` /
 * `listShared`:
 *   - точний `external_id` (case-insensitive, через `$1`),
 *   - плюс перевірка джерела через `source` колонку АБО канонічний префікс
 *     `external_id` (наприклад `olx-...`, `dimria-...`).
 *
 * `externalId` очікується у `$1` параметру виклику запиту. Функція
 * повертає лише SQL-рядок `WHERE`-частини; `externalId` у сигнатурі
 * лишається як документаційний нагад.
 */
// eslint-disable-next-line no-unused-vars
const buildSharedCatalogLookupSql = (source, _externalIdDoc) => {
    const baseLookup = `LOWER(external_id) = LOWER($1)`;
    let sourceClause;
    if (source === 'olx') {
        sourceClause = `(LOWER(COALESCE(source, '')) = 'olx' OR external_id ILIKE 'olx-%')`;
    } else if (source === 'dimria') {
        sourceClause = `(LOWER(COALESCE(source, '')) = 'dimria' OR external_id ILIKE 'dimria-%')`;
    } else {
        // xml — будь-що, що не є olx/dimria (включаючи NULL/порожню source колонку)
        sourceClause = `(LOWER(COALESCE(source, '')) = 'xml'
            OR (COALESCE(source, '') = ''
                AND (external_id IS NULL OR external_id !~* '^(olx|dimria)-')))`;
    }
    return `${baseLookup} AND ${sourceClause}`;
};

/**
 * Уніфікована витяжка `contact_phone` зі Shared_Catalog: спочатку колонка
 * `properties.contact_phone`, потім — канонічні поля у `raw_data`. Повертає
 * очищений рядок або `null`, якщо у джерелі немає явного телефону.
 * Жодної маскіровки тут НЕ робимо (на відміну від `listShared`): імпорт
 * — це внутрішня копія у CRM тенанта, рієлтор повинен бачити повний
 * номер (Req 7.3 — «контактні дані копіюються тільки якщо вони наявні у
 * Shared_Catalog»).
 */
const extractContactPhoneRaw = (row) => {
    const direct = typeof row?.contact_phone === 'string' ? row.contact_phone.trim() : '';
    if (direct) return direct;
    const raw = row?.raw_data;
    if (!raw || typeof raw !== 'object') return null;
    const candidates = [raw.phone, raw.contact_phone, raw.contactPhone, raw.phone_number, raw.phoneNumber, raw.seller_phone];
    for (const c of candidates) {
        if (c === null || c === undefined) continue;
        const s = String(c).trim();
        if (s) return s;
    }
    const phonesArr = Array.isArray(raw.phones) ? raw.phones : null;
    if (phonesArr) {
        for (const p of phonesArr) {
            const s = typeof p === 'string' ? p.trim() : p && typeof p === 'object' ? String(p.number || p.phone || '').trim() : '';
            if (s) return s;
        }
    }
    return null;
};

/**
 * Нормалізація JSONB-масиву images з рядка `properties`: JSONB → array,
 * JSON-text → parse, TEXT-array → array, інакше — `[]`. Дзеркалить
 * поведінку `coercePropertyField('images', ...)` з `crm.js`, але
 * працює на рівні JS-масиву — щоб `INSERT` міг зробити `to_jsonb($N)`.
 */
const normalizeImagesArray = (raw) => {
    if (Array.isArray(raw)) return raw.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
    if (typeof raw === 'string' && raw.trim()) {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                return parsed.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
            }
        } catch {
            return [raw.trim()];
        }
    }
    return [];
};

/**
 * Поля, що копіюються зі Shared_Catalog рядка у `crm_properties`.
 * Перелік зафіксовано у Requirement 7.3 — жодних інших колонок,
 * жодних трансформацій значень, які могли б зламати round-trip
 * (Property 25 у design.md).
 */
const IMPORT_COPIED_FIELDS = [
    'title', 'type', 'transaction', 'price', 'currency',
    'rooms', 'area', 'floor', 'floors_total',
    'city', 'district', 'microdistrict', 'address',
    'lat', 'lng',
    'description',
];

/**
 * Координати у Shared_Catalog можуть лежати у кількох колонках
 * (`final_lat/lng`, `map_lat/lng`, `feed_lat/lng`, `geo_lat/lng`). Для
 * CRM ми копіюємо найбільш «рішучий» варіант у тому ж порядку, який
 * використовує `/api/properties` fast-path у `server/index.js` — це
 * гарантує, що рієлтор бачитиме таку саму позначку на мапі, як на
 * публічному сайті.
 */
const pickBestCoord = (row, key) => {
    const candidates = [
        row[`final_${key}`],
        row[`map_${key}`],
        row[`${key}`],
        row[`feed_${key}`],
        row[`geo_${key}`],
    ];
    for (const c of candidates) {
        if (c === null || c === undefined || c === '') continue;
        const n = Number(c);
        if (Number.isFinite(n)) return n;
    }
    return null;
};

/**
 * Імпортує одну позицію зі Shared_Catalog у CRM тенанта.
 *
 * **Gating** (Req 7.5): викликає `ensureExternalSourcesOptionActive` ПЕРЕД
 * будь-яким SELECT-/INSERT-запитом — невдача → `OptionNotActiveError` →
 * HTTP 402 `option_not_active` у роут-шарі (task 20.4).
 *
 * **Пошук джерела** (Req 7.2): читає виключно з локальної таблиці
 * `properties`. Немає зовнішніх API-викликів до OLX/DomRia/XML. Якщо
 * рядок не знайдено (невірний `externalId`, приховано `hidden_until`,
 * або не відповідає `source`) — кидає `Error('source_not_found')` з
 * `.code = 'source_not_found'`, який роут-шар перетворить на HTTP 404.
 *
 * **Дедуплікація** (Req 7.4, 7.7, Property 26): перед INSERT робимо SELECT
 * у `crm_properties` за ключем `(tenant_id, imported_from=source, external_id)`.
 * Якщо рядок вже існує — повертаємо `{already_imported: true,
 * existing_crm_property_id}` без нового запису. Додатково, якщо між
 * SELECT та INSERT хтось паралельно вставив той самий ключ, унікальний
 * індекс `crm_properties_import_dedup_uidx` спрацьовує і ми ловимо
 * `23505` (unique_violation), повертаючи той самий результат — це
 * захищає від гонки.
 *
 * **Копіювання полів** (Req 7.3): копіюються усі поля з
 * `IMPORT_COPIED_FIELDS` (`title, type, transaction, price, currency,
 * rooms, area, floor, floors_total, city, district, microdistrict,
 * address, lat, lng, description`) + `images` (JSONB-нормалізовано).
 * `status = 'draft'` (Req 7.4). `imported_from = source`, `external_id =
 * normalizedExternalId` — для аудиту та дедуплікації. `external_source_link`
 * витягується з `raw_data` так само, як `extractSourceLink` у `listShared`,
 * щоб посилання на оригінал зберігалося у CRM-картці (Req 7.3 —
 * «Realtor_Agent міг сам зателефонувати джерелу»).
 *
 * **Контакти** (Req 7.3): якщо Shared_Catalog має `contact_phone`
 * (колонка або raw-поле) — копіюємо у `owner_phone`. Інакше — залишаємо
 * `null` і покладаємось виключно на `external_source_link`. Імена не
 * копіюємо, бо публічні фіди майже ніколи не містять надійного
 * `owner_name` (у OLX це може бути нікнейм продавця).
 *
 * **Actor** — не зберігається у `crm_properties` напряму (немає колонки
 * `imported_by`), але прокидається у `created_by` як `tg:{tgUserId}` у
 * тому ж форматі, що використовує решта CRM-модуля (див.
 * `createCrmProperty(..., {createdBy})`).
 *
 * @param {number|string} tenantId — поточний tenantId з `req.tenant`/`req.tenantAuth`.
 * @param {{source: string, externalId: string}} key — пара, яка ідентифікує
 *   рядок Shared_Catalog. `source` ∈ {'xml','olx','dimria'}.
 * @param {{tgUserId?: number|string, role?: string}|null} [actor=null]
 * @returns {Promise<{property?: object, imported?: boolean,
 *   already_imported?: boolean, existing_crm_property_id?: number}>}
 * @throws {OptionNotActiveError} якщо опція `external_sources` вимкнена.
 * @throws {Error} з `.code='invalid_source'` — невідоме джерело.
 * @throws {Error} з `.code='invalid_external_id'` — пустий externalId.
 * @throws {Error} з `.code='source_not_found'` — рядка у Shared_Catalog немає.
 *
 * _Requirements: 7.3, 7.4, 7.7 — task 20.2_
 */
export const importOne = async (tenantId, key = {}, actor = null) => {
    await ensureExternalSourcesOptionActive(tenantId);

    const source = normalizeImportSource(key?.source);
    if (!source) {
        const err = new Error('invalid_source');
        err.code = 'invalid_source';
        throw err;
    }
    const externalId = normalizeExternalId(key?.externalId);
    if (!externalId) {
        const err = new Error('invalid_external_id');
        err.code = 'invalid_external_id';
        throw err;
    }

    // 1) Знайти рядок у Shared_Catalog. Приховані (`hidden_until`) ігноруємо
    //    — якщо джерело зараз тимчасово скрите, рієлтору немає сенсу
    //    копіювати його у CRM (воно повернеться, коли `hidden_until` мине;
    //    тоді імпорт можна буде повторити).
    const lookupWhere = buildSharedCatalogLookupSql(source, externalId);
    const lookupSql = `
        SELECT
            id,
            source,
            external_id,
            title,
            type,
            transaction,
            price,
            currency,
            rooms,
            area,
            floor,
            floors_total,
            city,
            district,
            microdistrict,
            address,
            lat,
            lng,
            feed_lat,
            feed_lng,
            map_lat,
            map_lng,
            final_lat,
            final_lng,
            geo_lat,
            geo_lng,
            description,
            images,
            image_url,
            contact_phone,
            raw_data
        FROM properties
        WHERE ${lookupWhere}
          AND (hidden_until IS NULL OR hidden_until < NOW())
        ORDER BY updated_at DESC NULLS LAST, id DESC
        LIMIT 1
    `;
    const lookupRes = await query(lookupSql, [externalId]);
    const sourceRow = lookupRes?.rows?.[0] || null;
    if (!sourceRow) {
        const err = new Error('source_not_found');
        err.code = 'source_not_found';
        throw err;
    }

    // 2) Dedup-check: не створювати другу копію (Req 7.7).
    const dedupRes = await query(
        `SELECT id FROM crm_properties
         WHERE tenant_id IS NOT DISTINCT FROM $1
           AND imported_from = $2
           AND external_id = $3
         ORDER BY id DESC
         LIMIT 1`,
        [tenantId, source, externalId],
    );
    const existing = dedupRes?.rows?.[0];
    if (existing) {
        return {
            already_imported: true,
            existing_crm_property_id: Number(existing.id),
        };
    }

    // 3) Зібрати INSERT-вектор. Координати — «найкращий» варіант
    //    (final > map > feed/geo), так само як у публічному каталозі.
    const lat = pickBestCoord(sourceRow, 'lat');
    const lng = pickBestCoord(sourceRow, 'lng');
    const images = normalizeImagesArray(sourceRow.images ?? sourceRow.image_url);
    const externalSourceLink = extractSourceLink(sourceRow.raw_data);
    const ownerPhone = extractContactPhoneRaw(sourceRow);

    // `created_by` у форматі `tg:{id}` — це конвенція, яку використовує
    // платформний CRM (див. `createCrmProperty`) та яку читають audit-лог
    // та UI-переглядач авторства. Якщо `actor` не надано — залишаємо NULL.
    let createdBy = null;
    if (actor && (actor.tgUserId ?? actor.tg_user_id ?? actor.id)) {
        const rawId = String(actor.tgUserId ?? actor.tg_user_id ?? actor.id).trim();
        if (rawId) createdBy = `tg:${rawId}`;
    }

    const insertCols = [
        'tenant_id',
        ...IMPORT_COPIED_FIELDS,
        'images',
        'status',
        'imported_from',
        'external_id',
        'external_source_link',
        'owner_phone',
        'created_by',
    ];
    const insertValues = [
        tenantId,
        // IMPORT_COPIED_FIELDS values
        sourceRow.title ?? null,
        sourceRow.type ?? null,
        sourceRow.transaction ?? null,
        sourceRow.price === null || sourceRow.price === undefined ? null : Number(sourceRow.price),
        sourceRow.currency ?? null,
        sourceRow.rooms === null || sourceRow.rooms === undefined ? null : Number(sourceRow.rooms),
        sourceRow.area === null || sourceRow.area === undefined ? null : Number(sourceRow.area),
        sourceRow.floor === null || sourceRow.floor === undefined ? null : Number(sourceRow.floor),
        sourceRow.floors_total === null || sourceRow.floors_total === undefined ? null : Number(sourceRow.floors_total),
        sourceRow.city ?? null,
        sourceRow.district ?? null,
        sourceRow.microdistrict ?? null,
        sourceRow.address ?? null,
        lat,
        lng,
        sourceRow.description ?? null,
        // JSONB для `images` — серіалізуємо як JSON-string; PG перетворить у jsonb через каст.
        JSON.stringify(images),
        'draft',                 // Req 7.4
        source,                  // imported_from
        externalId,              // external_id
        externalSourceLink,      // external_source_link
        ownerPhone,              // copy тільки за наявності (Req 7.3)
        createdBy,
    ];

    const placeholders = insertValues.map((_, i) => {
        // images column — $N::jsonb, інакше PG інтерпретує як text.
        const col = insertCols[i];
        if (col === 'images') return `$${i + 1}::jsonb`;
        return `$${i + 1}`;
    });

    const insertSql = `
        INSERT INTO crm_properties (${insertCols.join(', ')})
        VALUES (${placeholders.join(', ')})
        RETURNING *
    `;

    try {
        const insRes = await query(insertSql, insertValues);
        const row = insRes?.rows?.[0] || null;
        return { property: row, imported: true };
    } catch (e) {
        // 23505 = unique_violation. Може спрацювати у гонці: два паралельні
        // виклики з тим самим `(tenant, source, externalId)` — один вставить,
        // інший впаде в unique. У цьому разі повертаємо `already_imported`
        // з актуальним `existing_crm_property_id`, читаючи його з БД.
        if (e && (e.code === '23505' || /duplicate key/.test(String(e.message || '')))) {
            const retryRes = await query(
                `SELECT id FROM crm_properties
                 WHERE tenant_id IS NOT DISTINCT FROM $1
                   AND imported_from = $2
                   AND external_id = $3
                 ORDER BY id DESC
                 LIMIT 1`,
                [tenantId, source, externalId],
            );
            const row = retryRes?.rows?.[0];
            if (row) {
                return {
                    already_imported: true,
                    existing_crm_property_id: Number(row.id),
                };
            }
        }
        throw e;
    }
};

// ---------------------------------------------------------------------------
// syncFromSource — освіжити price/description/images з Shared_Catalog (task 20.3)
// ---------------------------------------------------------------------------

/**
 * Поверхневе порівняння масивів картинок. Після `normalizeImagesArray`
 * обидві сторони — це `string[]`, тож порядок та самі URL значущі
 * (перестановка трактується як зміна, бо UI показує їх як галерею).
 */
const imageListsEqual = (a, b) => {
    if (a === b) return true;
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) return false;
    }
    return true;
};

/**
 * Нормалізація числового price для порівняння: `NULL`/`undefined` → `null`,
 * все інше — `Number`. Це дозволяє уникнути false-positive на changed
 * через відмінність типу `'100.00'` (string з PG) vs `100` (number у live-рядку).
 */
const normalizePriceForCompare = (raw) => {
    if (raw === null || raw === undefined) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
};

/**
 * Синхронізує імпортований `crm_properties` рядок з поточним станом
 * відповідного Shared_Catalog рядка у таблиці `properties`.
 *
 * **Gating** (Req 7.5): викликає `ensureExternalSourcesOptionActive`
 * ПЕРЕД будь-яким SELECT/UPDATE. Тенант без активної опції
 * `external_sources` отримує `OptionNotActiveError` → HTTP 402
 * `option_not_active` на рівні роуту (task 20.4).
 *
 * **Що оновлюється** (Req 7.8): виключно `price`, `currency`, `description`,
 * `images` (+ службове `updated_at = NOW()`). Будь-які інші поля — і
 * особливо локальні правки рієлтора `status`, `notes`, `assigned_to`,
 * `owner_client_id`, `publish_to_tenant_site`,
 * `publish_to_shared_catalog_no_fee`, а також контактні `owner_phone`,
 * `owner_name` — NEVER не перезаписуються. SET-список свідомо вузький,
 * щоб звичайна sync-дія не скидала поступ у воронці продажів.
 *
 * **Джерело даних** (Req 7.2): читаємо з локальної `properties`. Жодних
 * зовнішніх API-викликів — якщо Shared_Catalog синхронізатор ще не
 * оновив рядок, ми віддамо те, що є. Live-рядок шукаємо тим самим
 * `buildSharedCatalogLookupSql` хелпером, що й `importOne` — щоб
 * поведінка «спарювання» рядків була симетричною з моментом імпорту.
 *
 * **Помилки** (роут-шар 20.4 мапить на HTTP):
 *   - `invalid_crm_property_id`      — не-позитивний/не-число `crmPropertyId` → 400.
 *   - `not_found`                    — немає рядка у `crm_properties` для
 *     `(id, tenant_id)` → 404. Захищає від cross-tenant access (Req 4).
 *   - `not_importable`               — рядок створений вручну
 *     (`imported_from IS NULL OR external_id IS NULL`) або має
 *     non-live `imported_from` (наприклад `'tenant'`, `'user'`) →
 *     синхронізувати нема з чим → 409/422 на розсуд роут-шару.
 *   - `source_no_longer_available`   — оригінальний рядок зник зі
 *     Shared_Catalog (видалено з фіда, `hidden_until` активне) → 410.
 *
 * **Ідемпотентність**: якщо live-рядок не змінився — UPDATE все одно
 * виконується (torkaye `updated_at`), але `changed_fields` буде пустим
 * масивом. UI може орієнтуватися саме на `changed_fields.length === 0`,
 * щоб показати «все актуально».
 *
 * @param {number|string} tenantId — активний tenantId з
 *   `req.tenant`/`req.tenantAuth`. MUST NOT бути `null` для tenant-модуля.
 * @param {number|string} crmPropertyId — id рядка у `crm_properties`, який
 *   раніше був імпортований через `importOne`.
 * @returns {Promise<{property: object, synced: true, changed_fields: string[]}>}
 * @throws {OptionNotActiveError} якщо опція `external_sources` вимкнена.
 * @throws {Error} з `.code='invalid_crm_property_id'`.
 * @throws {Error} з `.code='not_found'` (+ `.status=404`).
 * @throws {Error} з `.code='not_importable'`.
 * @throws {Error} з `.code='source_no_longer_available'`.
 *
 * _Requirements: 7.8 — task 20.3_
 */
export const syncFromSource = async (tenantId, crmPropertyId) => {
    await ensureExternalSourcesOptionActive(tenantId);

    const pid = Number.parseInt(String(crmPropertyId ?? ''), 10);
    if (!Number.isFinite(pid) || pid <= 0) {
        const err = new Error('invalid_crm_property_id');
        err.code = 'invalid_crm_property_id';
        throw err;
    }

    // 1) Load the imported CRM row. Scoped to (id, tenant_id) — cross-tenant
    //    IDs return `not_found` (no info leak; Req 4.4 — opaque отказ).
    const crmRes = await query(
        `SELECT id, tenant_id, imported_from, external_id,
                price, currency, description, images
         FROM crm_properties
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2
         LIMIT 1`,
        [pid, tenantId],
    );
    const crmRow = crmRes?.rows?.[0] || null;
    if (!crmRow) {
        const err = new Error('not_found');
        err.code = 'not_found';
        err.status = 404;
        throw err;
    }

    // 2) Must be an imported row — manually-created records have no source
    //    rival to sync from. The CHECK constraint allows also 'tenant'/'user'
    //    for `imported_from`, which are NOT live catalogs: we reject those
    //    here via `normalizeImportSource` (it accepts only xml/olx/dimria).
    if (!crmRow.imported_from || !crmRow.external_id) {
        const err = new Error('not_importable');
        err.code = 'not_importable';
        throw err;
    }
    const source = normalizeImportSource(crmRow.imported_from);
    const externalId = normalizeExternalId(crmRow.external_id);
    if (!source || !externalId) {
        const err = new Error('not_importable');
        err.code = 'not_importable';
        throw err;
    }

    // 3) Find the live Shared_Catalog row using the SAME pairing rule that
    //    `importOne` used at copy-time, via the shared helper.
    const lookupWhere = buildSharedCatalogLookupSql(source, externalId);
    const lookupSql = `
        SELECT price, currency, description, images, image_url
        FROM properties
        WHERE ${lookupWhere}
          AND (hidden_until IS NULL OR hidden_until < NOW())
        ORDER BY updated_at DESC NULLS LAST, id DESC
        LIMIT 1
    `;
    const lookupRes = await query(lookupSql, [externalId]);
    const sourceRow = lookupRes?.rows?.[0] || null;
    if (!sourceRow) {
        const err = new Error('source_no_longer_available');
        err.code = 'source_no_longer_available';
        throw err;
    }

    // 4) Compute fresh values. `images` use the shared normaliser so that
    //    JSONB/JSON-string/TEXT[] variants all land as `string[]` before
    //    we serialise to JSONB back into `crm_properties`.
    const newPrice = normalizePriceForCompare(sourceRow.price);
    const newCurrency = sourceRow.currency ?? null;
    const newDescription = sourceRow.description ?? null;
    const newImages = normalizeImagesArray(sourceRow.images ?? sourceRow.image_url);

    // 5) UPDATE with a tightly-scoped SET-list. Everything outside of
    //    `price, currency, description, images, updated_at` is preserved —
    //    this is the whole point of Req 7.8.
    const updateSql = `
        UPDATE crm_properties
        SET price = $2,
            currency = $3,
            description = $4,
            images = $5::jsonb,
            updated_at = NOW()
        WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $6
        RETURNING *
    `;
    const updRes = await query(updateSql, [
        pid,
        newPrice,
        newCurrency,
        newDescription,
        JSON.stringify(newImages),
        tenantId,
    ]);
    const updatedRow = updRes?.rows?.[0] || null;

    // 6) Compute `changed_fields` by comparing pre-update values (from the
    //    CRM row we loaded at step 1) against the freshly-fetched source
    //    values. We compare the PRE-write CRM state vs the NEW state — not
    //    the post-write row — so that `updated_at` bumps do not mislead us
    //    into reporting phantom changes.
    const changed = [];
    const oldPrice = normalizePriceForCompare(crmRow.price);
    if (oldPrice !== newPrice) changed.push('price');
    if ((crmRow.currency ?? null) !== newCurrency) changed.push('currency');
    if ((crmRow.description ?? null) !== newDescription) changed.push('description');
    const oldImages = normalizeImagesArray(crmRow.images);
    if (!imageListsEqual(oldImages, newImages)) changed.push('images');

    return {
        property: updatedRow,
        synced: true,
        changed_fields: changed,
    };
};
