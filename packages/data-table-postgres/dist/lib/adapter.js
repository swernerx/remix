import { getTablePrimaryKey } from '@remix-run/data-table';
import pg from 'pg';
import { compilePostgresOperation } from "./sql-compiler.js";
/**
 * `DatabaseAdapter` implementation for postgres-compatible clients.
 */
export class PostgresDatabaseAdapter {
    /**
     * The SQL dialect identifier reported by this adapter.
     */
    dialect = 'postgres';
    /**
     * Feature flags describing the postgres behaviors supported by this adapter.
     */
    capabilities;
    #config;
    #client;
    #maintenanceDatabase;
    #template;
    #transactions = new Map();
    #transactionCounter = 0;
    constructor(config, options = {}) {
        if (isPostgresQueryable(config)) {
            this.#client = config;
        }
        else {
            this.#config = config;
            this.#client = new pg.Pool(config);
        }
        this.#maintenanceDatabase = options.maintenanceDatabase ?? 'postgres';
        this.#template = options.template ?? 'template0';
        this.capabilities = {
            returning: true,
            savepoints: true,
            upsert: true,
            transactionalDdl: true,
            migrationLock: true,
        };
    }
    /**
     * Compiles a data-manipulation operation to postgres SQL statements.
     * @param operation Operation to compile.
     * @returns Compiled SQL statements.
     */
    compileSql(operation) {
        let compiled = compilePostgresOperation(operation);
        return [{ text: compiled.text, values: compiled.values }];
    }
    /**
     * Executes a postgres data-manipulation request.
     * @param request Request to execute.
     * @returns Execution result.
     */
    async execute(request) {
        if (request.operation.kind === 'insertMany' && request.operation.values.length === 0) {
            return {
                affectedRows: 0,
                insertId: undefined,
                rows: request.operation.returning ? [] : undefined,
            };
        }
        let statement = compilePostgresOperation(request.operation);
        let client = this.#resolveClient(request.transaction);
        let result = await client.query(statement.text, statement.values);
        let rows = normalizeRows(result.rows);
        if (request.operation.kind === 'count' || request.operation.kind === 'exists') {
            rows = normalizeCountRows(rows);
        }
        return {
            rows,
            affectedRows: normalizeAffectedRows(request.operation.kind, result.rowCount, rows),
            insertId: normalizeInsertId(request.operation.kind, request.operation, rows),
        };
    }
    /**
     * Executes a multi-statement postgres SQL script.
     *
     * Postgres natively supports multi-statement scripts when `query` is called
     * without a parameter array.
     * @param sql SQL script to execute.
     * @param transaction Optional transaction token.
     * @returns A promise that resolves once execution completes.
     */
    async executeScript(sql, transaction) {
        let client = this.#resolveClient(transaction);
        await client.query(sql);
    }
    /**
     * Checks whether a table exists in postgres.
     * @param table Table reference to inspect.
     * @param transaction Optional transaction token.
     * @returns `true` when the table exists.
     */
    async hasTable(table, transaction) {
        let relation = toPostgresRelationName(table);
        let client = this.#resolveClient(transaction);
        let result = await client.query('select to_regclass($1) is not null as "exists"', [relation]);
        let row = result.rows[0];
        return toBooleanExists(row?.exists);
    }
    /**
     * Checks whether a column exists in postgres.
     * @param table Table reference to inspect.
     * @param column Column name to look up.
     * @param transaction Optional transaction token.
     * @returns `true` when the column exists.
     */
    async hasColumn(table, column, transaction) {
        let relation = toPostgresRelationName(table);
        let client = this.#resolveClient(transaction);
        let result = await client.query('select exists (select 1 from pg_attribute where attrelid = to_regclass($1) and attname = $2 and attnum > 0 and not attisdropped) as "exists"', [relation, column]);
        let row = result.rows[0];
        return toBooleanExists(row?.exists);
    }
    /**
     * Starts a postgres transaction.
     * @param options Transaction options.
     * @returns Transaction token.
     */
    async beginTransaction(options) {
        let releaseOnClose = false;
        let transactionClient;
        if (isPostgresPool(this.#client)) {
            transactionClient = await this.#client.connect();
            releaseOnClose = true;
        }
        else {
            transactionClient = this.#client;
        }
        await transactionClient.query('begin');
        if (options?.isolationLevel || options?.readOnly !== undefined) {
            await transactionClient.query(buildSetTransactionStatement(options));
        }
        this.#transactionCounter += 1;
        let token = { id: 'tx_' + String(this.#transactionCounter) };
        this.#transactions.set(token.id, {
            client: transactionClient,
            releaseOnClose,
        });
        return token;
    }
    /**
     * Commits an open postgres transaction.
     * @param token Transaction token to commit.
     * @returns A promise that resolves when the transaction is committed.
     */
    async commitTransaction(token) {
        let transaction = this.#transactions.get(token.id);
        if (!transaction) {
            throw new Error('Unknown transaction token: ' + token.id);
        }
        try {
            await transaction.client.query('commit');
        }
        finally {
            this.#transactions.delete(token.id);
            if (transaction.releaseOnClose) {
                releasePostgresClient(transaction.client);
            }
        }
    }
    /**
     * Rolls back an open postgres transaction.
     * @param token Transaction token to roll back.
     * @returns A promise that resolves when the transaction is rolled back.
     */
    async rollbackTransaction(token) {
        let transaction = this.#transactions.get(token.id);
        if (!transaction) {
            throw new Error('Unknown transaction token: ' + token.id);
        }
        try {
            await transaction.client.query('rollback');
        }
        finally {
            this.#transactions.delete(token.id);
            if (transaction.releaseOnClose) {
                releasePostgresClient(transaction.client);
            }
        }
    }
    /**
     * Creates a savepoint in an open postgres transaction.
     * @param token Transaction token to use.
     * @param name Savepoint name.
     * @returns A promise that resolves when the savepoint is created.
     */
    async createSavepoint(token, name) {
        let client = this.#transactionClient(token);
        await client.query('savepoint ' + quoteIdentifier(name));
    }
    /**
     * Rolls back to a savepoint in an open postgres transaction.
     * @param token Transaction token to use.
     * @param name Savepoint name.
     * @returns A promise that resolves when the rollback completes.
     */
    async rollbackToSavepoint(token, name) {
        let client = this.#transactionClient(token);
        await client.query('rollback to savepoint ' + quoteIdentifier(name));
    }
    /**
     * Releases a savepoint in an open postgres transaction.
     * @param token Transaction token to use.
     * @param name Savepoint name.
     * @returns A promise that resolves when the savepoint is released.
     */
    async releaseSavepoint(token, name) {
        let client = this.#transactionClient(token);
        await client.query('release savepoint ' + quoteIdentifier(name));
    }
    /**
     * Acquires the postgres migration lock.
     * @returns A promise that resolves when the lock is acquired.
     */
    async wipe() {
        let config = this.#configOrThrow('wipe');
        let database = resolvePostgresDatabaseName(config);
        await this.#closePool();
        let maintenance = new pg.Client(this.#maintenanceConfig());
        await maintenance.connect();
        try {
            await maintenance.query('select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()', [database]);
            await maintenance.query('drop database if exists ' + quoteIdentifier(database));
            await maintenance.query('create database ' +
                quoteIdentifier(database) +
                ' template ' +
                quoteIdentifier(this.#template));
        }
        finally {
            await maintenance.end();
        }
        await this.#replacePool();
    }
    async acquireMigrationLock() {
        await this.#client.query('select pg_advisory_lock(hashtext($1))', ['data_table_migrations']);
    }
    /**
     * Releases the postgres migration lock.
     * @returns A promise that resolves when the lock is released.
     */
    async releaseMigrationLock() {
        await this.#client.query('select pg_advisory_unlock(hashtext($1))', ['data_table_migrations']);
    }
    async #closePool() {
        this.#transactions.clear();
        if (isPostgresPool(this.#client)) {
            await this.#client.end();
        }
    }
    #configOrThrow(method) {
        if (!this.#config) {
            throw new Error('Postgres adapter ' + method + '() requires config-based construction');
        }
        return this.#config;
    }
    #maintenanceConfig() {
        return { ...this.#configOrThrow('maintenance'), database: this.#maintenanceDatabase };
    }
    async #replacePool() {
        await this.#closePool().catch(() => undefined);
        if (this.#config) {
            this.#client = new pg.Pool(this.#config);
        }
    }
    #resolveClient(token) {
        if (!token) {
            return this.#client;
        }
        return this.#transactionClient(token);
    }
    #transactionClient(token) {
        let transaction = this.#transactions.get(token.id);
        if (!transaction) {
            throw new Error('Unknown transaction token: ' + token.id);
        }
        return transaction.client;
    }
}
/**
 * Creates a postgres `DatabaseAdapter`.
 * @param config Postgres pool configuration.
 * @param options Optional adapter capability overrides.
 * @returns A configured postgres adapter.
 * @example
 * ```ts
 * import { createDatabase } from 'remix/data-table'
 * import { createPostgresDatabaseAdapter } from 'remix/data-table/postgres'
 *
 * let adapter = createPostgresDatabaseAdapter({ connectionString: process.env.DATABASE_URL })
 * let db = createDatabase(adapter)
 * ```
 */
export function createPostgresDatabaseAdapter(config, options) {
    return new PostgresDatabaseAdapter(config, options);
}
function isPostgresQueryable(value) {
    return typeof value === 'object' && value !== null && 'query' in value;
}
function isPostgresPool(client) {
    return 'connect' in client && typeof client.connect === 'function';
}
function resolvePostgresDatabaseName(config) {
    let database = config?.database ?? resolveDatabaseNameFromConnectionString(config?.connectionString);
    if (database) {
        return database;
    }
    return process.env.PGDATABASE ?? 'postgres';
}
function resolveDatabaseNameFromConnectionString(connectionString) {
    if (!connectionString) {
        return undefined;
    }
    try {
        let url = new URL(connectionString);
        let database = decodeURIComponent(url.pathname.replace(/^\//, ''));
        return database || undefined;
    }
    catch {
        return undefined;
    }
}
function releasePostgresClient(client) {
    let release = client.release;
    release?.();
}
function buildSetTransactionStatement(options) {
    let parts = ['set transaction'];
    if (options.isolationLevel) {
        parts.push('isolation level ' + options.isolationLevel);
    }
    if (options.readOnly !== undefined) {
        parts.push(options.readOnly ? 'read only' : 'read write');
    }
    return parts.join(' ');
}
function normalizeRows(rows) {
    return rows.map((row) => {
        if (typeof row !== 'object' || row === null) {
            return {};
        }
        return { ...row };
    });
}
function normalizeCountRows(rows) {
    return rows.map((row) => {
        let count = row.count;
        if (typeof count === 'string') {
            let numeric = Number(count);
            if (!Number.isNaN(numeric)) {
                return {
                    ...row,
                    count: numeric,
                };
            }
        }
        if (typeof count === 'bigint') {
            return {
                ...row,
                count: Number(count),
            };
        }
        return row;
    });
}
function normalizeAffectedRows(kind, rowCount, rows) {
    if (kind === 'select' || kind === 'count' || kind === 'exists') {
        return undefined;
    }
    if (rowCount !== null) {
        return rowCount;
    }
    if (kind === 'raw') {
        return undefined;
    }
    return rows.length;
}
function normalizeInsertId(kind, operation, rows) {
    if (!isInsertOperationKind(kind) || !isInsertOperation(operation)) {
        return undefined;
    }
    let primaryKey = getTablePrimaryKey(operation.table);
    if (primaryKey.length !== 1) {
        return undefined;
    }
    let key = primaryKey[0];
    let row = rows[rows.length - 1];
    return row ? row[key] : undefined;
}
function quoteIdentifier(value) {
    return '"' + value.replace(/"/g, '""') + '"';
}
function toPostgresRelationName(table) {
    if (table.schema) {
        return quoteIdentifier(table.schema) + '.' + quoteIdentifier(table.name);
    }
    return quoteIdentifier(table.name);
}
function toBooleanExists(value) {
    if (typeof value === 'boolean') {
        return value;
    }
    if (typeof value === 'number') {
        return value > 0;
    }
    if (typeof value === 'string') {
        return value === 't' || value === 'true' || value === '1';
    }
    return false;
}
function isInsertOperationKind(kind) {
    return kind === 'insert' || kind === 'insertMany' || kind === 'upsert';
}
function isInsertOperation(operation) {
    return (operation.kind === 'insert' || operation.kind === 'insertMany' || operation.kind === 'upsert');
}
