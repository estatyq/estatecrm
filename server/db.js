import dotenv from 'dotenv';
import fs from 'fs';
import pg from 'pg';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env from parent directory
dotenv.config({ path: path.join(__dirname, '..', '.env') });
const localEnvPath = path.join(__dirname, '..', '.env.local');
if (fs.existsSync(localEnvPath)) {
    dotenv.config({ path: localEnvPath, override: true });
}

const { Pool } = pg;

const poolConfig = {
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'password',
    database: process.env.DB_NAME || 'realestate',
    port: process.env.DB_PORT || 5432,
    max: Number(process.env.PG_POOL_MAX) || 20,
    idleTimeoutMillis: Number(process.env.PG_IDLE_TIMEOUT_MS) || 30000,
    connectionTimeoutMillis: Number(process.env.PG_CONNECTION_TIMEOUT_MS) || 10000,
    statement_timeout: Number(process.env.PG_STATEMENT_TIMEOUT_MS) || 120000,
};

const queryTimeoutMs = Number(process.env.PG_QUERY_TIMEOUT_MS);
if (Number.isFinite(queryTimeoutMs) && queryTimeoutMs > 0) {
    poolConfig.query_timeout = queryTimeoutMs;
}

const maxUses = Number(process.env.PG_POOL_MAX_USES);
if (Number.isFinite(maxUses) && maxUses > 0) {
    poolConfig.maxUses = maxUses;
}

const pool = new Pool(poolConfig);

pool.on('error', (err) => {
    console.error('PG POOL ERROR:', err);
});

const isPgConnectTimeoutError = (err) => /timeout exceeded when trying to connect/i.test(String(err?.message || err || ''));

const logPoolState = (label, extra = {}) => {
    console.error(label, {
        totalCount: Number(pool.totalCount || 0),
        idleCount: Number(pool.idleCount || 0),
        waitingCount: Number(pool.waitingCount || 0),
        max: Number(pool.options?.max || 0),
        ...extra,
    });
};

const _origConnect = pool.connect.bind(pool);
pool.connect = (...args) => {
    const last = args[args.length - 1];
    const isCallback = typeof last === 'function';

    const ensureClientErrorHandler = (client) => {
        if (!client) return;
        if (client.__estate_pg_error_handler_attached) return;
        client.__estate_pg_error_handler_attached = true;
        client.on('error', (err) => {
            console.error('PG CLIENT ERROR:', err);
        });
    };

    if (isCallback) {
        const cb = last;
        const wrappedCb = (err, client, done) => {
            ensureClientErrorHandler(client);
            return cb(err, client, done);
        };
        return _origConnect(...args.slice(0, -1), wrappedCb);
    }

    return _origConnect(...args)
        .then((client) => {
            ensureClientErrorHandler(client);
            return client;
        })
        .catch((err) => {
            if (isPgConnectTimeoutError(err)) {
                logPoolState('PG CONNECT TIMEOUT:', {
                    message: err?.message || String(err),
                });
            }
            throw err;
        });
};

export const query = async (text, params) => {
    try {
        return await pool.query(text, params);
    } catch (err) {
        if (isPgConnectTimeoutError(err)) {
            const statement = typeof text === 'string'
                ? text.replace(/\s+/g, ' ').trim().slice(0, 240)
                : '';
            logPoolState('PG QUERY CONNECT TIMEOUT:', {
                message: err?.message || String(err),
                statement,
            });
        }
        throw err;
    }
};
export { pool };
