import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';
import { SCHEMA_STATEMENTS, schema } from './schema.js';

export const DEFAULT_DATABASE_URL = 'postgres://codepilot:codepilot@localhost:5432/codepilot';

export type DrizzleDb = PgDatabase<any, typeof schema>;

export interface DatabaseOptions {
  databaseUrl?: string;
  pool?: Pool;
  drizzleDb?: DrizzleDb;
  connectionTimeoutMs?: number;
  onAlert?: (message: string, error?: unknown) => void;
}

export class Database {
  private db: DrizzleDb | null = null;
  private ownedPool: Pool | null = null;
  private externalPool: Pool | null = null;
  private externalPoolErrorHandler: ((err: Error) => void) | null = null;
  private readonly onAlert: (message: string, error?: unknown) => void;

  constructor(private readonly options: DatabaseOptions = {}) {
    this.onAlert = options.onAlert ?? ((msg, err) => console.error(msg, err));
  }

  public async init(): Promise<void> {
    let candidateDb: DrizzleDb;
    let candidateOwnedPool: Pool | null = null;
    let candidateExternalPool: Pool | null = null;
    let candidateExternalErrorHandler: ((err: Error) => void) | null = null;

    const attachPoolErrorHandler = (pool: Pool): ((err: Error) => void) => {
      const handler = (err: Error) => {
        this.onAlert('[ALERT][PostgreSQL] Unexpected error on idle pool client.', err);
      };
      pool.on('error', handler);
      return handler;
    };

    if (this.options.drizzleDb) {
      candidateDb = this.options.drizzleDb;
    } else if (this.options.pool) {
      candidateExternalPool = this.options.pool;
      candidateExternalErrorHandler = attachPoolErrorHandler(this.options.pool);
      candidateDb = drizzle(this.options.pool, { schema });
    } else {
      const url = (
        this.options.databaseUrl ??
        process.env.DATABASE_URL ??
        DEFAULT_DATABASE_URL
      ).trim();

      if (!url) {
        const msg = '[ALERT][PostgreSQL] DATABASE_URL is required and cannot be empty.';
        this.onAlert(msg);
        throw new Error('FATAL: DATABASE_URL is required and cannot be empty.');
      }

      candidateOwnedPool = new Pool({
        connectionString: url,
        connectionTimeoutMillis: this.options.connectionTimeoutMs ?? 5000,
      });
      attachPoolErrorHandler(candidateOwnedPool);
      candidateDb = drizzle(candidateOwnedPool, { schema });
    }

    try {
      await candidateDb.execute(sql`SELECT 1`);
      for (const statement of SCHEMA_STATEMENTS) {
        await candidateDb.execute(sql.raw(statement));
      }
      this.db = candidateDb;
      this.ownedPool = candidateOwnedPool;
      this.externalPool = candidateExternalPool;
      this.externalPoolErrorHandler = candidateExternalErrorHandler;
    } catch (err) {
      if (candidateExternalPool && candidateExternalErrorHandler) {
        candidateExternalPool.off('error', candidateExternalErrorHandler);
      }
      if (candidateOwnedPool) {
        try {
          await candidateOwnedPool.end();
        } catch {
          // Best-effort cleanup after failed startup probe
        }
      }
      const msg = '[ALERT][PostgreSQL] Failed to connect or initialize schema during startup.';
      this.onAlert(msg, err);
      throw new Error(`FATAL: Failed to initialize PostgreSQL: ${String(err)}`, { cause: err });
    }
  }

  public get client(): DrizzleDb {
    if (!this.db) {
      throw new Error('Database has not been initialized. Call init() first.');
    }
    return this.db;
  }

  public async transaction<T>(fn: (tx: DrizzleDb) => Promise<T>): Promise<T> {
    return this.client.transaction(fn);
  }

  public async close(): Promise<void> {
    const owned = this.ownedPool;
    const external = this.externalPool;
    const errorHandler = this.externalPoolErrorHandler;

    this.db = null;
    this.ownedPool = null;
    this.externalPool = null;
    this.externalPoolErrorHandler = null;

    if (external && errorHandler) {
      external.off('error', errorHandler);
    }

    if (owned) {
      await owned.end();
    }
  }
}
