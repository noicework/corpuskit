import { durablePortalBackup } from './portal-backup.ts'
import type { PortalBackupStore } from '../../api/src/portal-backup.ts'
import { effectiveAskInsights, guardrailCounts } from '../../api/src/stores.ts'
import { DuplicateReviewStore } from '../../api/src/duplicate-store.ts'
import { AnswerRecordStore } from '../../api/src/answer-record-store.ts'
import { EvaluationStore } from '../../api/src/evaluation-store.ts'
import type { LinkCheck, LinkHealthStoreApi } from '../../api/src/link-health.ts'
import {
  DEFAULT_PORTAL_COLOURS,
  DEFAULT_RESEARCH_ENRICHMENT,
  type Enrichment,
  type KgProposal,
  KgProposalSchema,
  NEW_PORTAL_PALETTE,
  type TenantConfig,
  TenantConfigSchema,
  type TenantSummary,
} from '@research-portal/core'
import type {
  BrandingAsset,
  BrandingAssetStore,
  BrandingKind,
  LayoutImageKind,
} from '../../api/src/app.ts'
import { type BindingStoreApi, SealedBindingStore } from '../../api/src/bindings.ts'
import { BindingCryptoError } from '../../api/src/binding-crypto.ts'
import { getPlatformDomain } from '../../../packages/core/src/platform-domain.ts'
import { PortalLifecycleStore } from '../../api/src/lifecycle-store.ts'
import type { EnrichmentStoreApi } from '../../api/src/enrichments.ts'
import type { KgProposalStoreApi } from '../../api/src/kg.ts'
import type { Suggestion, SuggestionStoreApi } from '../../api/src/interrogate.ts'
import { type RbacDatabase, RbacState, type RbacStores } from '../../api/src/rbac-state.ts'
import {
  ANSWER_FEEDBACK_DAYS,
  ANSWER_FEEDBACK_KEEP,
  type AnswerFeedback,
  asksIn,
  type AskWindow,
  type FeedbackRating,
  type FeedbackStoreApi,
  isAskInsight,
  keptRatings,
  LEARNING_ID_PATTERN,
  type MatchedAnswers,
  WEAK_GROUNDEDNESS,
} from '../../api/src/stores.ts'
import {
  parseSiteFeedbackRecord,
  SITE_FEEDBACK_KEEP,
  siteFeedbackCutoff,
  type SiteFeedbackRecord,
  type SiteFeedbackStoreApi,
} from '../../api/src/site-feedback.ts'
import type {
  AskInsight,
  EnrichmentCollisionPolicy,
  EnrichmentImportResult,
  EnrichmentRecords,
  EvidenceItem,
  InsightRecord,
  InsightsStoreApi,
  InsightsSummary,
  Investigation,
  InvestigationArtefact,
  InvestigationStoreApi,
  McpKeyRecord,
  McpKeyStoreApi,
  RoutingLogApi,
  RoutingRecord,
  SessionsStoreApi,
  Source,
  SourceStoreApi,
  SourceSummary,
  StoredSession,
  UsageEvent,
  UsageEventWindow,
  Watch,
  WatchStoreApi,
} from '../../api/src/stores.ts'
import {
  brandingLayer,
  type BrandingPatch,
  type NewTenantInput,
  patchedBranding,
  retiredSlugs,
  showcasePortals,
  tenantConfig,
  type TenantPatch,
  tenantRecord,
  tenantSlugs,
  type TenantStoreApi,
  tenantSummary,
  validateTenantPatch,
  withPlatformHostname,
} from '../../api/src/tenants.ts'
import {
  aliasesFor,
  type AliasWriteResult,
  applyAlias,
  type PortalAlias,
  reservedHostnames,
  storedAliases,
  type StoredPortalAlias,
  withoutAlias,
  withPrimaryAlias,
} from '../../api/src/portal-aliases.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  appendAudit,
  type AuditInput,
  AuditWriteError,
  createAuditEvent,
} from '../../api/src/audit.ts'
import type { LocalMutationScope } from '../../api/src/audit-execution.ts'
import type { ErasureTransaction } from '../../api/src/portal-erasure.ts'
import { DECLARATIONS } from '../../api/src/permissions.ts'
import {
  decodeScopedKeyRecords,
  KeyPortalSlugSchema,
  KeyTimeSchema,
  migrateLegacyKeyRecord,
  type ScopedKeyRecord,
} from '../../api/src/scoped-key-record.ts'

import {
  decodeLegacyWatches,
  decodeWatchCollection,
  encodeResearchOwner,
  encodeStorageIdentifier,
  equalResearchOwner,
  legacyAnonymousSegment,
  legacySegment,
  ownedRecord,
  readLegacyInvestigation,
  readLegacySession,
  readOwnedRecord,
  type ResearchOwner,
  researchOwnerValue,
  watchOwner,
} from '../../api/src/research-owner.ts'

type SqlValue = ArrayBuffer | string | number | null
type SqlRow = Record<string, SqlValue>

export interface SqlStorageLike {
  exec<T extends SqlRow>(query: string, ...bindings: unknown[]): {
    toArray(): T[]
    one(): T
  }
}

/**
 * A synchronous JSON/blob store over a Durable Object's SQLite database.
 * Keeping the adapter synchronous preserves the mature route/store contracts
 * while SQLite output gates make every mutation durable before the response.
 */
interface LocalContext {
  input: Omit<AuditInput, 'outcome'>
  signal: AbortSignal
  closed: boolean
  failure?: AuditWriteError
  parent?: LocalContext
}

export class DurableState {
  readonly rbacDatabase: RbacDatabase
  readonly rbac: RbacState
  private readonly localContext = new AsyncLocalStorage<LocalContext>()
  private mutating = false
  readonly localMutations: LocalMutationScope = {
    run: (input, signal, work) => {
      const parent = this.localContext.getStore()
      const context: LocalContext = {
        input,
        signal,
        closed: false,
        parent: parent?.input.requestId === input.requestId ? parent : undefined,
        failure: undefined as AuditWriteError | undefined,
      }
      return this.localContext.run(context, async () => {
        try {
          const result = await work()
          if (context.failure) throw context.failure
          return result
        } catch (error) {
          throw context.failure ?? error
        } finally {
          context.closed = true
        }
      })
    },
  }

  /** Covers whole synchronous store methods, including their multiple SQL statements. */
  localMutation<T>(operation: string, args: unknown[], work: () => T): T {
    const context = this.localContext.getStore()
    if (!context) return work()
    this.guardLocalScope()
    const declaration = DECLARATIONS.find((d) => d.kind === 'local' && d.path === operation)
    if (!declaration) throw this.failLocalAudit()
    if (this.mutating) return work()
    try {
      return this.rbacDatabase.transactionSync(() => {
        this.mutating = true
        const result = work()
        // A refused alias write changed nothing, so it records no mutation.
        if (operation === 'tenants.setAlias' && (result as { ok?: boolean }).ok === false) {
          return result
        }
        const first = args[0] as
          | { tenant?: string; slug?: string; id?: string }
          | string
          | undefined
        const slug = typeof first === 'string' ? first : first?.tenant
        const returnedId = typeof result === 'object' && result !== null && 'id' in result
          ? result.id
          : typeof result === 'object' && result !== null && 'slug' in result
          ? result.slug
          : undefined
        const [store, method] = operation.split('.')
        const argumentId = store === 'sessions'
          ? (method === 'put' ? (args[2] as { id: string }).id : args[2])
          : store === 'investigations'
          ? (method === 'updateEvidence' || method === 'removeEvidence' ? args[3] : args[2])
          : store === 'watches'
          ? (method === 'remove' ? args[2] : method === 'update' ? args[1] : undefined)
          : ['sources', 'linkHealth', 'mcpKeys', 'enrichments', 'branding', 'suggestions'].includes(
              store!,
            )
          ? args[1]
          : typeof first === 'string'
          ? first
          : first?.slug
        const id = returnedId ?? (typeof first === 'object' ? first?.id : undefined) ??
          (typeof argumentId === 'string' ? argumentId : undefined) ?? context.input.target.id
        const safeId = typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,159}$/.test(id)
          ? id
          : undefined
        const detail = context.input.detail as Record<string, unknown>
        appendAudit(
          this.rbac.audit,
          createAuditEvent({
            ...context.input,
            action: 'local.mutation',
            outcome: 'success',
            scope: declaration.scope === 'platform'
              ? { kind: 'platform' }
              : slug
              ? { kind: 'portal', slug }
              : context.input.scope,
            target: { kind: operation.split('.')[0]!, ...(safeId ? { id: safeId } : {}) },
            detail: {
              permission: declaration.permission,
              mutation: operation,
              ...(detail?.operation ? { operation: detail.operation } : {}),
              ...(detail?.sessionOid
                ? { sessionOid: detail.sessionOid, sessionTenantId: detail.sessionTenantId }
                : {}),
            },
          }),
        )
        if (
          (operation === 'tenants.patch' &&
            ['tenant.access.update', 'tenant.configuration.update', 'tenant.behaviour.update']
              .includes(
                context.input.action,
              )) ||
          (operation === 'duplicates.decide' && context.input.action === 'duplicate.review') ||
          (operation === 'lifecycle.set' && context.input.action === 'portal.lifecycle.update') ||
          (operation === 'tenants.setAlias' && context.input.action === 'portal.alias.set') ||
          (operation === 'tenants.removeAlias' && context.input.action === 'portal.alias.remove')
        ) {
          appendAudit(this.rbac.audit, createAuditEvent({ ...context.input, outcome: 'success' }))
        }
        return result
      })
    } catch (error) {
      if (error instanceof AuditWriteError) this.failLocalAudit(error)
      throw error
    } finally {
      this.mutating = false
    }
  }

  private failLocalAudit(error = new AuditWriteError()): AuditWriteError {
    for (let context = this.localContext.getStore(); context; context = context.parent) {
      context.failure = error
    }
    return error
  }

  private guardLocalScope(): void {
    for (let context = this.localContext.getStore(); context; context = context.parent) {
      context.signal.throwIfAborted()
      if (context.failure) throw context.failure
      if (context.closed) throw this.failLocalAudit()
    }
  }

  /**
   * Run a declared mutation as one SQLite transaction. Inside a request it is audited like any
   * other store mutation; outside one it still commits or rolls back as a whole.
   */
  atomically<T>(operation: string, args: unknown[], work: () => T): T {
    if (this.localContext.getStore()) return this.localMutation(operation, args, work)
    return this.rbacDatabase.transactionSync(work)
  }

  /** Join an existing synchronous mutation, or atomically commit cache and completion. */
  completeEnrichmentMutation(work: () => void): void {
    if (this.mutating) work()
    else this.rbacDatabase.transactionSync(work)
  }

  /** Fail closed if a new store method bypasses the declared synchronous boundary. */
  private guardLocalWrite(): void {
    const context = this.localContext.getStore()
    if (!context) return
    this.guardLocalScope()
    if (!this.mutating) throw this.failLocalAudit()
  }

  auditedStore<T extends object>(name: string, store: T): T {
    return new Proxy(store, {
      get: (target, property, receiver) => {
        const value = Reflect.get(target, property, receiver)
        if (typeof value !== 'function') return value
        const operation = `${name}.${String(property)}`
        if (!DECLARATIONS.some((d) => d.kind === 'local' && d.path === operation)) {
          return value.bind(target)
        }
        return (...args: unknown[]) =>
          this.localMutation(operation, args, () => value.apply(target, args))
      },
    })
  }

  constructor(
    private readonly sql: SqlStorageLike,
    private readonly transactions?: Pick<RbacDatabase, 'transactionSync'>,
    now: () => number = Date.now,
  ) {
    let inTransaction = false
    const transactionSync = <T>(callback: () => T): T => {
      if (!transactions) throw new Error('RBAC requires a transaction capability')
      if (inTransaction) throw new Error('Nested RBAC transactions are not supported')
      if (callback.constructor.name === 'AsyncFunction') {
        throw new Error('RBAC transactions must be synchronous')
      }
      return transactions.transactionSync(() => {
        inTransaction = true
        try {
          const result = callback()
          if (
            result !== null && (typeof result === 'object' || typeof result === 'function') &&
            'then' in result
          ) {
            throw new Error('RBAC transactions must be synchronous')
          }
          return result
        } finally {
          inTransaction = false
        }
      })
    }
    this.rbacDatabase = {
      exec: (query, ...bindings) => {
        const write = () => {
          sql.exec(query, ...bindings)
        }
        if (inTransaction) write()
        else transactionSync(write)
      },
      all: <T extends object>(
        query: string,
        ...bindings: import('../../api/src/rbac-state.ts').SqlValue[]
      ): T[] => sql.exec(query, ...bindings).toArray() as T[],
      transactionSync,
    }
    this.rbac = new RbacState(this.rbacDatabase, now)
  }

  migrate(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS branding_assets (
        key TEXT PRIMARY KEY,
        bytes BLOB NOT NULL,
        content_type TEXT NOT NULL,
        version TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS enrichment_records (
        tenant_slug TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        enrichment TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_slug, agent_id, resource_id)
      );
      CREATE TABLE IF NOT EXISTS routing_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_slug TEXT NOT NULL,
        record TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS routing_records_by_tenant
        ON routing_records (tenant_slug, id);
      CREATE TABLE IF NOT EXISTS answer_feedback (
        tenant_slug TEXT NOT NULL,
        learning_id TEXT NOT NULL,
        good INTEGER NOT NULL,
        comment TEXT,
        rated_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_slug, learning_id)
      );
      CREATE INDEX IF NOT EXISTS answer_feedback_by_tenant
        ON answer_feedback (tenant_slug, rated_at);
      CREATE TABLE IF NOT EXISTS site_feedback (
        tenant_slug TEXT NOT NULL,
        id TEXT NOT NULL,
        record TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_slug, id)
      );
      CREATE INDEX IF NOT EXISTS site_feedback_by_created
        ON site_feedback (created_at);
      CREATE INDEX IF NOT EXISTS site_feedback_by_tenant
        ON site_feedback (tenant_slug, created_at);
    `)
    // Legacy construction remains usable until the Worker injects storage in plan 02-04.
    if (this.transactions) this.rbac.migrate()
    // Startup only: lookups cannot create an internal system actor or rewrite key state.
    const changes = this.sql.exec<{ key: string; value: string }>(
      "SELECT key, value FROM state WHERE key LIKE 'mcp-keys:%'",
    ).toArray().flatMap((row) => {
      const slug = KeyPortalSlugSchema.parse(row.key.slice('mcp-keys:'.length))
      const raw: unknown = JSON.parse(row.value)
      const records = decodeScopedKeyRecords(raw, slug)
      return (raw as { v?: number }[]).some((record) => record.v === undefined)
        ? [{ key: row.key, slug, records }]
        : []
    })
    if (changes.length) {
      this.rbacDatabase.transactionSync(() => {
        for (const change of changes) {
          this.put(change.key, change.records)
          appendAudit(
            this.rbac.audit,
            createAuditEvent({
              requestId: crypto.randomUUID(),
              actor: { kind: 'system' },
              action: 'local.mutation',
              scope: { kind: 'portal', slug: change.slug },
              target: { kind: 'migration', id: 'scoped-keys-v1' },
              outcome: 'success',
              detail: { permission: 'keys.manage', mutation: 'mcpKeys.add' },
            }),
          )
        }
      })
    }
  }

  get<T>(key: string, fallback: T): T {
    const row = this.sql.exec<{ value: string }>(
      'SELECT value FROM state WHERE key = ?',
      key,
    ).toArray()[0]
    if (!row) return fallback
    try {
      return JSON.parse(row.value) as T
    } catch (error) {
      if (key === 'bindings') throw new BindingCryptoError('binding_storage_invalid')
      if (/^portal-(?:lifecycle|asks|capacity|suspension|deletes):/.test(key)) {
        throw new Error('Invalid persisted portal lifecycle')
      }
      if (key.startsWith('research-v2:')) throw new Error('Invalid persisted owned state')
      if (key.startsWith('answer-records:')) throw new Error('Invalid persisted answer records')
      if (key.startsWith('mcp-keys:')) throw new Error('Invalid persisted key state')
      console.error(JSON.stringify({ message: 'invalid durable JSON', key, error: String(error) }))
      if (key === 'tenants') throw new Error('Invalid persisted portal configuration')
      return fallback
    }
  }

  put(key: string, value: unknown): void {
    this.guardLocalWrite()
    this.sql.exec(
      `INSERT INTO state (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      key,
      JSON.stringify(value),
      Date.now(),
    )
  }

  delete(key: string): void {
    this.guardLocalWrite()
    this.sql.exec('DELETE FROM state WHERE key = ?', key)
  }

  /** Whether a row is stored under the key, whether or not its value can be read. */
  has(key: string): boolean {
    return this.sql.exec<{ found: number }>(
      'SELECT count(*) AS found FROM state WHERE key = ?',
      key,
    ).one().found > 0
  }

  /** Keys without decoding values, including corrupt data that portal erasure must remove. */
  keys(prefix: string): string[] {
    return this.sql.exec<{ key: string }>(
      'SELECT key FROM state WHERE key >= ? AND key < ? ORDER BY key',
      prefix,
      prefixUpperBound(prefix),
    ).toArray().map((row) => row.key)
  }

  list<T>(prefix: string): { key: string; value: T }[] {
    return this.sql.exec<{ key: string; value: string }>(
      'SELECT key, value FROM state WHERE key >= ? AND key < ? ORDER BY key',
      prefix,
      prefixUpperBound(prefix),
    ).toArray().flatMap((row) => {
      try {
        return [{ key: row.key, value: JSON.parse(row.value) as T }]
      } catch (error) {
        if (prefix.startsWith('answer-records:')) {
          throw new Error('Invalid persisted answer records')
        }
        if (prefix.startsWith('research-v2:')) throw new Error('Invalid persisted owned state')
        console.error(
          JSON.stringify({ message: 'invalid durable JSON', key: row.key, error: String(error) }),
        )
        return []
      }
    })
  }

  /** Delete the listed state rows, counting those that were there. */
  eraseKeys(keys: readonly (string | undefined)[]): number {
    this.guardLocalWrite()
    let erased = 0
    for (const key of keys) {
      if (key === undefined || !this.has(key)) continue
      this.sql.exec('DELETE FROM state WHERE key = ?', key)
      erased++
    }
    return erased
  }

  /** Delete every row of `table` whose key starts with `prefix`, counting them. */
  erasePrefix(table: 'state' | 'branding_assets', prefix: string | undefined): number {
    this.guardLocalWrite()
    if (prefix === undefined) return 0
    const range = [prefix, prefixUpperBound(prefix)]
    const erased = this.sql.exec<{ n: number }>(
      `SELECT count(*) AS n FROM ${table} WHERE key >= ? AND key < ?`,
      ...range,
    ).one().n
    if (erased) this.sql.exec(`DELETE FROM ${table} WHERE key >= ? AND key < ?`, ...range)
    return erased
  }

  /** Delete every row a table keeps for the portal in its `tenant_slug` column, counting them. */
  eraseTenantRows(
    table: 'enrichment_records' | 'routing_records' | 'answer_feedback' | 'site_feedback',
    slug: string,
  ): number {
    this.guardLocalWrite()
    const erased = this.sql.exec<{ n: number }>(
      `SELECT count(*) AS n FROM ${table} WHERE tenant_slug = ?`,
      slug,
    ).one().n
    if (erased) this.sql.exec(`DELETE FROM ${table} WHERE tenant_slug = ?`, slug)
    return erased
  }

  /** Append one routing decision and trim the tenant's log to `keep` rows. */
  appendRouting(slug: string, record: unknown, keep: number): void {
    this.guardLocalWrite()
    this.sql.exec(
      'INSERT INTO routing_records (tenant_slug, record, created_at) VALUES (?, ?, ?)',
      slug,
      JSON.stringify(record),
      Date.now(),
    )
    this.sql.exec(
      `DELETE FROM routing_records WHERE tenant_slug = ? AND id NOT IN (
         SELECT id FROM routing_records WHERE tenant_slug = ? ORDER BY id DESC LIMIT ?
       )`,
      slug,
      slug,
      keep,
    )
  }

  /**
   * Keep a reader's rating, one row per answer (a later rating of the same answer replaces it),
   * then drop the portal's ratings older than `cutoff`, and past `keep` the ones `keptRatings`
   * lets go: ratings of answers the ask log does not hold before any it does.
   */
  putFeedback(
    slug: string,
    feedback: AnswerFeedback,
    keep: number,
    cutoff: number,
    matched?: MatchedAnswers,
  ): void {
    this.guardLocalWrite()
    this.sql.exec(
      `INSERT INTO answer_feedback (tenant_slug, learning_id, good, comment, rated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(tenant_slug, learning_id) DO UPDATE SET
         good = excluded.good, comment = excluded.comment, rated_at = excluded.rated_at`,
      slug,
      feedback.learningId,
      feedback.good ? 1 : 0,
      feedback.text ?? null,
      Date.parse(feedback.ts),
    )
    this.sql.exec(
      'DELETE FROM answer_feedback WHERE tenant_slug = ? AND rated_at < ?',
      slug,
      cutoff,
    )
    const count = this.sql.exec<{ n: number }>(
      'SELECT count(*) AS n FROM answer_feedback WHERE tenant_slug = ?',
      slug,
    ).one().n
    if (count <= keep) return
    const ratings = this.sql.exec<{ learning_id: string; rated_at: number }>(
      'SELECT learning_id, rated_at FROM answer_feedback WHERE tenant_slug = ?',
      slug,
    ).toArray().map((row) => ({
      learningId: row.learning_id,
      ts: new Date(row.rated_at).toISOString(),
    }))
    const kept = new Set(keptRatings(ratings, keep, matched).map((rating) => rating.learningId))
    for (const rating of ratings) {
      if (kept.has(rating.learningId)) continue
      this.sql.exec(
        'DELETE FROM answer_feedback WHERE tenant_slug = ? AND learning_id = ?',
        slug,
        rating.learningId,
      )
    }
  }

  /**
   * The portal's ratings from `cutoff` on, newest first, at most `limit`, without their comments:
   * a bounded read of three small columns.
   */
  feedbackRatings(slug: string, cutoff: number, limit: number): FeedbackRating[] {
    return this.sql.exec<{ learning_id: string; good: number; rated_at: number }>(
      `SELECT learning_id, good, rated_at FROM answer_feedback
       WHERE tenant_slug = ? AND rated_at >= ?
       ORDER BY rated_at DESC, learning_id DESC LIMIT ?`,
      slug,
      cutoff,
      limit,
    ).toArray().flatMap((row) =>
      LEARNING_ID_PATTERN.test(row.learning_id)
        ? [{
          learningId: row.learning_id,
          good: row.good === 1,
          ts: new Date(row.rated_at).toISOString(),
        }]
        : []
    )
  }

  /** Remove every portal's ratings older than `cutoff`, returning how many went. */
  purgeFeedback(cutoff: number): number {
    this.guardLocalWrite()
    const expired = this.sql.exec<{ n: number }>(
      'SELECT count(*) AS n FROM answer_feedback WHERE rated_at < ?',
      cutoff,
    ).one().n
    if (expired) this.sql.exec('DELETE FROM answer_feedback WHERE rated_at < ?', cutoff)
    return expired
  }

  /**
   * Keep a reader's message, replacing the row with its id, then drop the portal's messages
   * older than `cutoff` and, past `keep`, the oldest.
   */
  putSiteFeedback(slug: string, record: SiteFeedbackRecord, keep: number, cutoff: number): void {
    this.guardLocalWrite()
    this.sql.exec(
      `INSERT INTO site_feedback (tenant_slug, id, record, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(tenant_slug, id) DO UPDATE SET
         record = excluded.record, created_at = excluded.created_at`,
      slug,
      record.id,
      JSON.stringify(record),
      Date.parse(record.createdAt),
    )
    this.sql.exec(
      'DELETE FROM site_feedback WHERE tenant_slug = ? AND created_at < ?',
      slug,
      cutoff,
    )
    this.sql.exec(
      `DELETE FROM site_feedback WHERE tenant_slug = ? AND id NOT IN (
         SELECT id FROM site_feedback WHERE tenant_slug = ?
         ORDER BY created_at DESC, id DESC LIMIT ?
       )`,
      slug,
      slug,
      keep,
    )
  }

  /** The portal's messages from `cutoff` on, newest first, at most `limit`. */
  siteFeedbackRecords(slug: string, cutoff: number, limit: number): SiteFeedbackRecord[] {
    return this.sql.exec<{ record: string }>(
      `SELECT record FROM site_feedback WHERE tenant_slug = ? AND created_at >= ?
       ORDER BY created_at DESC, id DESC LIMIT ?`,
      slug,
      cutoff,
      limit,
    ).toArray().flatMap((row) => {
      try {
        const record = parseSiteFeedbackRecord(JSON.parse(row.record))
        return record ? [record] : []
      } catch {
        return []
      }
    })
  }

  /** Remove every portal's messages older than `cutoff`, returning how many went. */
  purgeSiteFeedback(cutoff: number): number {
    this.guardLocalWrite()
    const expired = this.sql.exec<{ n: number }>(
      'SELECT count(*) AS n FROM site_feedback WHERE created_at < ?',
      cutoff,
    ).one().n
    if (expired) this.sql.exec('DELETE FROM site_feedback WHERE created_at < ?', cutoff)
    return expired
  }

  /** The comments on the named answers, from `cutoff` on. */
  feedbackComments(
    slug: string,
    learningIds: readonly string[],
    cutoff: number,
  ): Record<string, string> {
    const ids = [...new Set(learningIds)].filter((id) => LEARNING_ID_PATTERN.test(id))
    const found: Record<string, string> = {}
    if (ids.length === 0) return found
    for (
      const row of this.sql.exec<{ learning_id: string; comment: string | null }>(
        `SELECT learning_id, comment FROM answer_feedback
         WHERE tenant_slug = ? AND rated_at >= ? AND comment IS NOT NULL
           AND learning_id IN (${ids.map(() => '?').join(', ')})`,
        slug,
        cutoff,
        ...ids,
      ).toArray()
    ) {
      if (row.comment) found[row.learning_id] = row.comment
    }
    return found
  }

  /** The tenant's routing decisions, newest first, at most `limit`. */
  routingRecords<T>(slug: string, limit: number): T[] {
    const rows = this.sql.exec<{ record: string }>(
      'SELECT record FROM routing_records WHERE tenant_slug = ? ORDER BY id DESC LIMIT ?',
      slug,
      limit,
    ).toArray()
    const out: T[] = []
    for (const row of rows) {
      try {
        out.push(JSON.parse(row.record) as T)
      } catch {
        // a torn row is skipped, as the file-backed log skips a torn line
      }
    }
    return out
  }

  enrichment(slug: string, agentId: string, resourceId: string): Enrichment | undefined {
    const row = this.sql.exec<{ enrichment: string }>(
      `SELECT enrichment FROM enrichment_records
       WHERE tenant_slug = ? AND agent_id = ? AND resource_id = ?`,
      slug,
      agentId,
      resourceId,
    ).toArray()[0]
    return row ? this.parseEnrichment(row.enrichment, slug, agentId, resourceId) : undefined
  }

  enrichmentRecords(slug: string): EnrichmentRecords {
    const rows = this.sql.exec<{
      agent_id: string
      resource_id: string
      enrichment: string
    }>(
      `SELECT agent_id, resource_id, enrichment FROM enrichment_records
       WHERE tenant_slug = ? ORDER BY agent_id, resource_id`,
      slug,
    ).toArray()
    const records: EnrichmentRecords = Object.create(null)
    for (const row of rows) {
      const enrichment = this.parseEnrichment(
        row.enrichment,
        slug,
        row.agent_id,
        row.resource_id,
      )
      if (!enrichment) continue
      const bucket = records[row.agent_id] ?? (records[row.agent_id] = Object.create(null))
      bucket[row.resource_id] = enrichment
    }
    return records
  }

  enrichmentsForAgent(slug: string, agentId: string): Record<string, Enrichment> {
    return this.enrichmentRecords(slug)[agentId] ?? {}
  }

  enrichmentCount(slug: string, agentId: string): number {
    return this.sql.exec<{ count: number }>(
      'SELECT COUNT(*) AS count FROM enrichment_records WHERE tenant_slug = ? AND agent_id = ?',
      slug,
      agentId,
    ).one().count
  }

  /** Whether any agent's row, in the table, is kept for this resource. */
  hasEnrichmentsFor(slug: string, resourceId: string): boolean {
    return this.sql.exec<{ found: number }>(
      `SELECT count(*) AS found FROM enrichment_records
       WHERE tenant_slug = ? AND resource_id = ?`,
      slug,
      resourceId,
    ).one().found > 0
  }

  /** Delete every agent's row for one resource, counting them. */
  deleteEnrichmentsFor(slug: string, resourceId: string): number {
    this.guardLocalWrite()
    const removed = this.sql.exec<{ n: number }>(
      `SELECT count(*) AS n FROM enrichment_records WHERE tenant_slug = ? AND resource_id = ?`,
      slug,
      resourceId,
    ).one().n
    if (removed) {
      this.sql.exec(
        'DELETE FROM enrichment_records WHERE tenant_slug = ? AND resource_id = ?',
        slug,
        resourceId,
      )
    }
    return removed
  }

  putEnrichment(slug: string, resourceId: string, enrichment: Enrichment): void {
    this.guardLocalWrite()
    this.sql.exec(
      `INSERT INTO enrichment_records
        (tenant_slug, agent_id, resource_id, enrichment, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(tenant_slug, agent_id, resource_id) DO UPDATE SET
         enrichment = excluded.enrichment, updated_at = excluded.updated_at`,
      slug,
      enrichment.schemaId,
      resourceId,
      JSON.stringify(enrichment),
      Date.now(),
    )
  }

  importEnrichments(
    slug: string,
    records: EnrichmentRecords,
    collision: EnrichmentCollisionPolicy,
  ): EnrichmentImportResult {
    this.guardLocalWrite()
    const existing = new Map<string, Set<string>>()
    for (
      const row of this.sql.exec<{ agent_id: string; resource_id: string }>(
        'SELECT agent_id, resource_id FROM enrichment_records WHERE tenant_slug = ?',
        slug,
      ).toArray()
    ) {
      const resources = existing.get(row.agent_id) ?? new Set<string>()
      resources.add(row.resource_id)
      existing.set(row.agent_id, resources)
    }

    let imported = 0
    let skipped = 0
    let overwritten = 0
    const now = Date.now()
    const writes: [string, string, string, string, number][] = []
    for (const [agentId, incoming] of Object.entries(records)) {
      const resources = existing.get(agentId) ?? new Set<string>()
      for (const [resourceId, enrichment] of Object.entries(incoming)) {
        const exists = resources.has(resourceId)
        if (exists && collision === 'skip') {
          skipped++
          continue
        }
        writes.push([
          slug,
          agentId,
          resourceId,
          JSON.stringify(enrichment),
          now,
        ])
        resources.add(resourceId)
        imported++
        if (exists) overwritten++
      }
      existing.set(agentId, resources)
    }

    // Twenty rows use exactly 100 bound parameters, the SQLite-backed
    // Durable Object maximum per query. Batching keeps a 3,163-record restore
    // comfortably inside the request CPU budget.
    for (let offset = 0; offset < writes.length; offset += 20) {
      const batch = writes.slice(offset, offset + 20)
      const placeholders = batch.map(() => '(?, ?, ?, ?, ?)').join(', ')
      this.sql.exec(
        `INSERT INTO enrichment_records
          (tenant_slug, agent_id, resource_id, enrichment, updated_at)
         VALUES ${placeholders}
         ON CONFLICT(tenant_slug, agent_id, resource_id) DO UPDATE SET
           enrichment = excluded.enrichment, updated_at = excluded.updated_at`,
        ...batch.flat(),
      )
    }

    // SQLite-backed Durable Objects coalesce this uninterrupted synchronous
    // sequence into one atomic transaction, so no partial import is visible.
    return { imported, skipped, overwritten, reasons: { existing: skipped } }
  }

  private parseEnrichment(
    value: string,
    slug: string,
    agentId: string,
    resourceId: string,
  ): Enrichment | undefined {
    try {
      return JSON.parse(value) as Enrichment
    } catch (error) {
      console.error(JSON.stringify({
        message: 'invalid durable enrichment JSON',
        slug,
        agentId,
        resourceId,
        error: String(error),
      }))
      return undefined
    }
  }

  getAsset(key: string): BrandingAsset | null {
    const row = this.sql.exec<{
      bytes: ArrayBuffer
      content_type: string
      version: string
    }>(
      'SELECT bytes, content_type, version FROM branding_assets WHERE key = ?',
      key,
    ).toArray()[0]
    if (!row) return null
    return {
      bytes: new Uint8Array(row.bytes),
      contentType: row.content_type,
      version: row.version,
    }
  }

  /** Each stored asset's key and version under `prefix`, without its bytes. */
  assetVersions(prefix: string): { key: string; version: string }[] {
    return this.sql.exec<{ key: string; version: string }>(
      'SELECT key, version FROM branding_assets WHERE key >= ? AND key < ? ORDER BY key',
      prefix,
      prefixUpperBound(prefix),
    ).toArray()
  }

  /** Delete one stored asset; whether there was one. */
  deleteAsset(key: string): boolean {
    this.guardLocalWrite()
    const found = this.sql.exec<{ n: number }>(
      'SELECT count(*) AS n FROM branding_assets WHERE key = ?',
      key,
    ).one().n
    if (found) this.sql.exec('DELETE FROM branding_assets WHERE key = ?', key)
    return found > 0
  }

  putAsset(key: string, asset: BrandingAsset): void {
    this.guardLocalWrite()
    const bytes = asset.bytes.buffer.slice(
      asset.bytes.byteOffset,
      asset.bytes.byteOffset + asset.bytes.byteLength,
    )
    this.sql.exec(
      `INSERT INTO branding_assets (key, bytes, content_type, version, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET bytes = excluded.bytes,
         content_type = excluded.content_type, version = excluded.version,
         updated_at = excluded.updated_at`,
      key,
      bytes,
      asset.contentType,
      asset.version,
      Date.now(),
    )
  }

  /**
   * Delete the records a removed portal leaves stored under its slug: sources, enrichments and
   * cached questions, insights, answer feedback, site feedback, suggestions, knowledge graph
   * proposals, research sessions, investigations, watches (current and pre-phase), branding
   * assets and routing decisions.
   * Removal itself already took the portal's binding and lifecycle records and revoked its access;
   * the revoked data keys and the audit events stay on record.
   */
  clearPortalRecords(slug: string): void {
    this.guardLocalWrite()
    const underPrefix = (table: string, prefix: string) =>
      this.sql.exec(
        `DELETE FROM ${table} WHERE key >= ? AND key < ?`,
        prefix,
        prefixUpperBound(prefix),
      )
    // A demo portal can deliberately reseed a retired slug. Its previous evaluation bank,
    // runs and delegated schedules must disappear with the other retained portal records.
    // Older standalone state adapters may not yet have initialised evaluation storage.
    for (const table of ['evaluation_sets', 'evaluation_runs', 'evaluation_schedules']) {
      if (
        this.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", table)
          .toArray().length
      ) {
        this.sql.exec(`DELETE FROM ${table} WHERE slug = ?`, slug)
      }
    }
    underPrefix('state', `research-v2:${encodeStorageIdentifier(slug)}:`)
    this.sql.exec('DELETE FROM enrichment_records WHERE tenant_slug = ?', slug)
    this.sql.exec('DELETE FROM routing_records WHERE tenant_slug = ?', slug)
    this.sql.exec('DELETE FROM answer_feedback WHERE tenant_slug = ?', slug)
    this.sql.exec('DELETE FROM site_feedback WHERE tenant_slug = ?', slug)
    const proposals = this.get<Record<string, unknown>>('kg-proposals', {})
    if (Object.hasOwn(proposals, slug)) {
      delete proposals[slug]
      this.put('kg-proposals', proposals)
    }
    // The remaining keys hold a sanitised slug. A slug that sanitising would change shares them
    // with another slug, so they are left for that portal.
    const plain = legacySegment(slug)
    if (!plain) return
    for (const kind of ['sources', 'enrichments', 'insights', 'suggestions', 'watches']) {
      this.sql.exec('DELETE FROM state WHERE key = ?', key(kind, plain))
    }
    underPrefix('state', `session:${plain}:`)
    underPrefix('state', `investigation:${plain}:`)
    underPrefix('branding_assets', `${key('branding', plain)}:`)
  }
}

/**
 * Half-open upper bound for a prefix scan, so `key >= prefix AND key < bound`
 * selects exactly the keys under `prefix`.
 *
 * A LIKE pattern cannot be used for this. The Workers SQLite runtime caps LIKE
 * pattern length far below the owner-scoped research prefixes this store
 * builds, and raises "LIKE or GLOB pattern too complex" when it evaluates one.
 * The pattern is only evaluated once there is a row to test, so an empty
 * Durable Object listed fine and every populated one failed the whole request:
 * Ask sessions and investigations returned 500 in production while single-key
 * reads kept working. A range over the primary key has no such limit, needs no
 * escaping, and uses the index instead of testing every row.
 */
function prefixUpperBound(prefix: string): string {
  const last = prefix.charCodeAt(prefix.length - 1)
  // An empty or unboundable prefix would silently widen the scan; refuse it.
  if (!Number.isFinite(last) || last >= 0xffff) {
    throw new Error('Unboundable storage prefix')
  }
  return prefix.slice(0, -1) + String.fromCharCode(last + 1)
}

function segment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'unknown'
}

/**
 * The key segment a one-record-per-portal store uses for `slug`, or undefined when sanitising
 * would change the slug: that record may be another portal's, so erasure leaves it alone.
 */
function portalSegment(slug: string): string | undefined {
  return segment(slug) === slug ? slug : undefined
}

function key(...parts: string[]): string {
  return parts.map(segment).join(':')
}

/** Copy only string bindings out of the generated Cloudflare Env object. */
export function stringEnv(env: object): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = {}
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === 'string') result[name] = value
  }
  return result
}

/** Credentials in the `bindings` state row; writes share the local mutation audit transaction. */
export class DurableBindingStore extends SealedBindingStore implements BindingStoreApi {
  constructor(state: DurableState, env: Record<string, string | undefined>) {
    super(
      {
        read: () => state.get<unknown>('bindings', undefined),
        write: (records, change) => {
          const put = () => state.put('bindings', records)
          // Migration runs at start-up, outside any request, like the other store upgrades.
          if (change.operation === 'bindings.migrate') put()
          else state.localMutation(change.operation, [change.slug], put)
        },
      },
      env,
      true,
    )
  }
}

interface TenantState {
  custom: Record<string, unknown>
  overrides: Record<string, unknown>
  disabled: string[]
  /** Slugs of removed portals; see `TenantStore`. */
  retired: string[]
  /** Registered host aliases of every portal; see `portal-aliases.ts`. */
  aliases: StoredPortalAlias[]
}

export class DurableTenantStore implements TenantStoreApi {
  constructor(
    private readonly state: DurableState,
    private readonly platformDomain: string,
    /** Hostnames the deployment keeps for itself, which are never a canonical hostname. */
    private readonly reserved: ReadonlySet<string> = new Set(),
    /** The seeded showcase portals this deployment serves (`SHOWCASE_PORTALS`); none by default. */
    private readonly showcase: ReadonlySet<string> = new Set(),
  ) {}

  /** A seeded showcase portal's configuration, when this deployment serves it. */
  private seedConfig(slug: string): TenantConfig | undefined {
    return this.showcase.has(slug) ? tenantConfig(slug) : undefined
  }

  /** Every slug that can hold a portal here: the showcase portals served, then those created. */
  private slugs(data: TenantState): Set<string> {
    return new Set([
      ...tenantSlugs().filter((slug) => this.showcase.has(slug)),
      ...Object.keys(data.custom).filter((slug) => !tenantConfig(slug)),
    ])
  }

  private load(): TenantState {
    const raw = tenantRecord(this.state.get<unknown>('tenants', {}))
    return {
      custom: Object.hasOwn(raw, 'custom') ? tenantRecord(raw.custom) : {},
      overrides: Object.hasOwn(raw, 'overrides') ? tenantRecord(raw.overrides) : {},
      disabled: Array.isArray(raw.disabled) ? raw.disabled : [],
      retired: retiredSlugs(raw.retired),
      aliases: storedAliases(raw.aliases),
    }
  }

  private save(value: TenantState): void {
    const { aliases, ...rest } = value
    // Written only once a portal has an alias, so the stored row keeps its shape until then.
    this.state.put('tenants', aliases.length ? { ...rest, aliases } : rest)
  }

  /**
   * Seed a portal a demo Worker provisions for itself (`initialiseDemo`, `initialiseAcmdDemo`).
   * This is the one path that takes a retired slug again, so a demo portal removed by an
   * administrator comes back on the next start. A seeded slug with no portal record starts clean:
   * whatever a removed portal left stored under it is cleared first. The slug stays retired.
   */
  seed(config: TenantConfig): void {
    if (tenantConfig(config.slug)) return
    const data = this.load()
    const parsed = TenantConfigSchema.parse(config)
    if (!Object.hasOwn(data.custom, config.slug)) this.state.clearPortalRecords(config.slug)
    data.custom[config.slug] = parsed
    this.save(data)
  }

  /** The portal's configuration, with its primary alias as the canonical hostname. */
  get(slug: string): TenantConfig | undefined {
    const data = this.load()
    const config = this.own(data, slug)
    return config && withPrimaryAlias(config, data.aliases, this.reserved)
  }

  /** The portal's configuration before its aliases apply. */
  private own(data: TenantState, slug: string): TenantConfig | undefined {
    const custom = Object.hasOwn(data.custom, slug)
      ? TenantConfigSchema.parse(data.custom[slug])
      : undefined
    if (custom && custom.slug !== slug) throw new Error('Invalid persisted portal slug')
    // A seed slug only ever serves its seed, and only where it is served: a stray record stored
    // under one (a restore, a hand edit) never becomes a portal of its own.
    const base = tenantConfig(slug) ? this.seedConfig(slug) : custom
    if (!base) return undefined
    if (!Object.hasOwn(data.overrides, slug)) return withPlatformHostname(base, this.platformDomain)
    const override = validateTenantPatch(data.overrides[slug])
    const { prompts: _prompts, ...configPatch } = override
    return withPlatformHostname(
      TenantConfigSchema.parse({ ...base, ...configPatch }),
      this.platformDomain,
    )
  }

  promptsFor(slug: string): import('@research-portal/core').PortalPrompts {
    this.get(slug)
    return this.existingPatch(this.load(), slug).prompts ?? {}
  }

  /** See `TenantStore.assignedHostname`. */
  assignedHostname(slug: string): string | undefined {
    return this.own(this.load(), slug)?.hostname
  }

  portalAliases(slug: string): PortalAlias[] {
    return aliasesFor(this.load().aliases, slug)
  }

  aliasHostnames(): string[] {
    const data = this.load()
    return data.aliases.filter((alias) => this.own(data, alias.slug)).map((alias) => alias.hostname)
  }

  aliasPortal(hostname: string): string | undefined {
    const data = this.load()
    const alias = data.aliases.find((record) => record.hostname === hostname)
    return alias && this.own(data, alias.slug) ? alias.slug : undefined
  }

  /**
   * See `TenantStore.setAlias`. The load, the check and the save below run without an await, and
   * the audited store wrapper runs them in one SQLite transaction, so two concurrent requests
   * for one hostname cannot both pass the check.
   */
  setAlias(
    slug: string,
    hostname: string,
    primary: boolean | undefined,
    limit: number,
  ): AliasWriteResult {
    const data = this.load()
    if (!this.own(data, slug)) return { ok: false, error: 'unknown_tenant' }
    const result = applyAlias(data.aliases, {
      slug,
      hostname,
      primary,
      limit,
      createdAt: new Date().toISOString(),
      claimed: (candidate) => this.claimedByAnother(data, slug, candidate),
    })
    if (!result.ok) return result
    this.save({ ...data, aliases: result.aliases })
    return { ok: true, aliases: aliasesFor(result.aliases, slug) }
  }

  removeAlias(slug: string, hostname: string): PortalAlias[] {
    const data = this.load()
    const aliases = withoutAlias(data.aliases, slug, hostname)
    if (aliases.length !== data.aliases.length) this.save({ ...data, aliases })
    return aliasesFor(aliases, slug)
  }

  private claimedByAnother(data: TenantState, slug: string, hostname: string): boolean {
    for (const other of this.slugs(data)) {
      if (other === slug) continue
      try {
        if (this.own(data, other)?.hostname === hostname) return true
      } catch {
        // A corrupt portal serves nothing, so it claims nothing.
      }
    }
    return false
  }

  private existingPatch(data: TenantState, slug: string): TenantPatch {
    return Object.hasOwn(data.overrides, slug) ? validateTenantPatch(data.overrides[slug]) : {}
  }

  isCustom(slug: string): boolean {
    return Boolean(this.load().custom[slug]) && !tenantConfig(slug)
  }

  isDisabled(slug: string): boolean {
    return this.load().disabled.includes(slug)
  }

  isRetired(slug: string): boolean {
    return this.load().retired.includes(slug)
  }

  setDisabled(slug: string, disabled: boolean): void {
    const data = this.load()
    const set = new Set(data.disabled)
    if (disabled) set.add(slug)
    else set.delete(slug)
    this.save({ ...data, disabled: [...set] })
  }

  /** See `TenantStore.patchBranding`: the write lands on the layer reads take branding from. */
  patchBranding(slug: string, branding: BrandingPatch): void {
    const base = this.get(slug)
    if (!base) return
    const data = this.load()
    const merged = patchedBranding(base.branding, branding)
    const override = this.existingPatch(data, slug)
    const custom = Object.hasOwn(data.custom, slug) && !tenantConfig(slug)
    if (brandingLayer(custom, override) === 'custom') {
      data.custom[slug] = { ...TenantConfigSchema.parse(data.custom[slug]), branding: merged }
    } else data.overrides[slug] = { ...override, branding: merged }
    this.save(data)
  }

  patch(slug: string, patch: TenantPatch): void {
    validateTenantPatch(patch)
    const base = this.get(slug)
    if (!base) throw new Error('Unknown portal')
    TenantConfigSchema.parse({ ...base, ...patch })
    const data = this.load()
    data.overrides[slug] = { ...this.existingPatch(data, slug), ...patch }
    this.save(data)
  }

  list(includeDisabled = false, visible?: (config: TenantConfig) => boolean): TenantSummary[] {
    const data = this.load()
    const rows: TenantSummary[] = []
    for (const slug of this.slugs(data)) {
      if (!includeDisabled && data.disabled.includes(slug)) continue
      let config: TenantConfig | undefined
      try {
        config = this.get(slug)
      } catch {
        // Corrupt portal configuration never appears in an aggregate response.
        continue
      }
      if (config && (!visible || visible(config))) rows.push(tenantSummary(config))
    }
    return rows
  }

  add(input: NewTenantInput, unavailable?: (slug: string) => boolean): TenantConfig {
    const data = this.load()
    const base = input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
    if (!base) throw new Error('The portal name must contain letters or numbers')
    let slug = base
    // A seeded showcase slug is never given to a new portal, served here or not, so turning the
    // showcase on later can never put a seed in front of a portal someone created.
    for (
      let index = 2;
      this.get(slug) || tenantConfig(slug) || data.retired.includes(slug) || unavailable?.(slug);
      index += 1
    ) slug = `${base}-${index}`
    const config = TenantConfigSchema.parse({
      slug,
      branding: {
        productName: input.name,
        organisation: input.organisation?.trim() || input.name,
        tagline: input.tagline?.trim() || 'Research, discovery and development',
        // As on the local server: a validated palette, with the portal's own colours kept.
        colours: { ...DEFAULT_PORTAL_COLOURS },
        paletteId: NEW_PORTAL_PALETTE,
      },
      searchPlaceholder: 'Search this portal…',
      topics: [],
      suggestedQuestions: [],
      entityTypes: [],
      relationTypes: [],
    })
    // Persist and return exactly what was created: a hostname comes only from domain attachment.
    data.custom[slug] = config
    this.save(data)
    return config
  }

  /** Remove a portal, retire its slug and drop its aliases in one write. */
  remove(slug: string): boolean {
    const data = this.load()
    if (!data.custom[slug] || tenantConfig(slug)) return false
    delete data.custom[slug]
    delete data.overrides[slug]
    data.disabled = data.disabled.filter((item) => item !== slug)
    if (!data.retired.includes(slug)) data.retired.push(slug)
    data.aliases = data.aliases.filter((alias) => alias.slug !== slug)
    this.save(data)
    return true
  }

  /** See `TenantStore.erase`. The retired slug stays, so the slug is never reused. */
  erase(slug: string): { configuration: number; aliases: number } {
    const data = this.load()
    if (this.seedConfig(slug) || Object.hasOwn(data.custom, slug)) {
      throw new Error('A live portal cannot be erased')
    }
    const configuration = [Object.hasOwn(data.overrides, slug), data.disabled.includes(slug)]
      .filter(Boolean).length
    const aliases = data.aliases.filter((alias) => alias.slug === slug).length
    if (configuration + aliases === 0) return { configuration, aliases }
    delete data.overrides[slug]
    data.disabled = data.disabled.filter((item) => item !== slug)
    data.aliases = data.aliases.filter((alias) => alias.slug !== slug)
    this.save(data)
    return { configuration, aliases }
  }
}

/** Usage records the Durable Object keeps per portal; past it, the oldest go first. */
export const DURABLE_ASKS_KEPT = 50_000

export class DurableInsightsStore implements InsightsStoreApi {
  constructor(private readonly state: DurableState) {}

  private records(slug: string): InsightRecord[] {
    return this.state.get(key('insights', slug), [])
  }

  private all(slug: string): AskInsight[] {
    return this.records(slug).filter(isAskInsight)
  }

  eventsBetween(slug: string, from: number, to: number): UsageEventWindow {
    const all = this.records(slug)
    return {
      events: all.filter((r): r is UsageEvent =>
        !isAskInsight(r) && Date.parse(r.ts) >= from && Date.parse(r.ts) < to
      ),
      keptSince: all.length >= DURABLE_ASKS_KEPT ? all[0]!.ts : null,
    }
  }

  erase(slug: string): number {
    const plain = portalSegment(slug)
    return this.state.eraseKeys([plain && key('insights', plain)])
  }

  record(slug: string, insight: InsightRecord): void {
    const all = this.records(slug)
    all.push(insight)
    this.state.put(key('insights', slug), all.slice(-DURABLE_ASKS_KEPT))
  }

  summary(slug: string, days = 90): InsightsSummary {
    const cutoff = Date.now() - days * 24 * 3600 * 1000
    const window = this.all(slug).filter((item) => Date.parse(item.ts) >= cutoff)
    const all = effectiveAskInsights(window)
    const answered = all.filter((item) => item.answered)
    const counts = new Map<string, number>()
    for (const item of all) {
      const normalised = item.question.trim().toLowerCase().replace(/[?.!]+$/, '')
      counts.set(normalised, (counts.get(normalised) ?? 0) + 1)
    }
    const average = (values: (number | null)[]): number | null => {
      const numbers = values.filter((value): value is number => value !== null)
      return numbers.length
        ? Math.round((numbers.reduce((sum, value) => sum + value, 0) / numbers.length) * 10) / 10
        : null
    }
    return {
      guardrails: guardrailCounts(window),
      totalAsks: all.length,
      answered: answered.length,
      unanswered: all.length - answered.length,
      avgGroundedness: average(answered.map((item) => item.groundedness)),
      avgAnswerRelevance: average(answered.map((item) => item.answerRelevance)),
      topQuestions: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(
        ([question, count]) => ({ question, count }),
      ),
      gaps: all.filter((item) =>
        !item.answered || (item.groundedness !== null && item.groundedness <= WEAK_GROUNDEDNESS)
      ).slice(-30).reverse().map((item) => ({
        question: item.question,
        ts: item.ts,
        reason: !item.answered
          ? 'No answer found in the corpus'
          : `Weak grounding (${item.groundedness}/5)`,
      })),
      recent: all.slice(-25).reverse().map((
        { learningId: _learningId, policyRequestId: _requestId, ...item },
      ) => item),
    }
  }

  /** The questions the named answers answered (see `AskInsight.learningId`). */
  questions(
    slug: string,
    learningIds: readonly string[],
  ): Record<string, { question: string; ts: string }> {
    const wanted = new Set(learningIds)
    const found: Record<string, { question: string; ts: string }> = {}
    if (wanted.size === 0) return found
    for (const item of this.all(slug)) {
      if (item.learningId && wanted.has(item.learningId)) {
        found[item.learningId] = { question: item.question, ts: item.ts }
      }
    }
    return found
  }

  /**
   * The asks from `from` up to `to` (epoch milliseconds), for a usage report. A full log may
   * have dropped older asks, so its record is complete only from its oldest.
   */
  asksBetween(slug: string, from: number, to: number): AskWindow {
    const all = this.all(slug)
    return {
      asks: asksIn(all, from, to),
      keptSince: this.records(slug).length >= DURABLE_ASKS_KEPT ? this.records(slug)[0]!.ts : null,
    }
  }
}

/** Answer feedback on the Durable Object: one `answer_feedback` row per rated answer. */
export class DurableFeedbackStore implements FeedbackStoreApi {
  constructor(
    private readonly state: DurableState,
    private readonly now: () => number = Date.now,
  ) {}

  private cutoff(): number {
    return this.now() - ANSWER_FEEDBACK_DAYS * 24 * 3600 * 1000
  }

  record(slug: string, feedback: AnswerFeedback, matched?: MatchedAnswers): void {
    this.state.putFeedback(slug, feedback, ANSWER_FEEDBACK_KEEP, this.cutoff(), matched)
  }

  ratings(slug: string): FeedbackRating[] {
    return this.state.feedbackRatings(slug, this.cutoff(), ANSWER_FEEDBACK_KEEP)
  }

  comments(slug: string, learningIds: readonly string[]): Record<string, string> {
    return this.state.feedbackComments(slug, learningIds, this.cutoff())
  }

  /** Every portal's ratings past the window, for the daily maintenance pass. */
  purgeExpired(): number {
    return this.state.purgeFeedback(this.cutoff())
  }

  erase(slug: string): number {
    return this.state.eraseTenantRows('answer_feedback', slug)
  }
}

/** Readers' messages on the Durable Object: one `site_feedback` row per message. */
export class DurableSiteFeedbackStore implements SiteFeedbackStoreApi {
  constructor(
    private readonly state: DurableState,
    private readonly now: () => number = Date.now,
  ) {}

  save(slug: string, record: SiteFeedbackRecord): void {
    this.state.putSiteFeedback(slug, record, SITE_FEEDBACK_KEEP, siteFeedbackCutoff(this.now()))
  }

  recent(slug: string, limit: number): SiteFeedbackRecord[] {
    return this.state.siteFeedbackRecords(
      slug,
      siteFeedbackCutoff(this.now()),
      Math.max(0, Math.min(limit, SITE_FEEDBACK_KEEP)),
    )
  }

  /** Every portal's messages past the window, for the daily maintenance pass. */
  purgeExpired(): number {
    return this.state.purgeSiteFeedback(siteFeedbackCutoff(this.now()))
  }

  erase(slug: string): number {
    return this.state.eraseTenantRows('site_feedback', slug)
  }
}

/**
 * D13: the pre-phase key prefix for an anonymous owner, derivable only when the portal and raw
 * client id survived the old segment sanitisation unchanged.
 */
function legacyPrefix(
  kind: 'session' | 'investigation',
  slug: string,
  owner: ResearchOwner | string,
): string | undefined {
  const portal = legacySegment(slug)
  const client = legacyAnonymousSegment(owner)
  return portal && client ? `${kind}:${portal}:${client}:` : undefined
}

export class DurableSessionsStore implements SessionsStoreApi {
  constructor(private readonly state: DurableState) {}

  private prefix(slug: string, clientId: ResearchOwner | string): string {
    return 'research-v2:' + encodeStorageIdentifier(slug) + ':sessions:' +
      encodeResearchOwner(clientId) + ':'
  }
  private legacyKey(
    slug: string,
    clientId: ResearchOwner | string,
    id: string,
  ): string | undefined {
    const prefix = legacyPrefix('session', slug, clientId)
    const segment = legacySegment(id)
    return prefix && segment ? prefix + segment : undefined
  }
  /** A pre-phase record is this anonymous owner's when its raw ids survived the old mapping. */
  private legacyGet(
    slug: string,
    clientId: ResearchOwner | string,
    id: string,
  ): StoredSession | undefined {
    const key = this.legacyKey(slug, clientId, id)
    return key ? readLegacySession(this.state.get<unknown>(key, undefined), id) : undefined
  }
  private legacyList(slug: string, clientId: ResearchOwner | string): StoredSession[] {
    const prefix = legacyPrefix('session', slug, clientId)
    if (!prefix) return []
    return this.state.list<unknown>(prefix).flatMap(({ key, value }) => {
      const session = readLegacySession(value)
      return session && key === prefix + session.id ? [session] : []
    })
  }

  list(
    slug: string,
    clientId: ResearchOwner | string,
  ): { id: string; title: string; updatedAt: string }[] {
    const current = this.state.list<unknown>(this.prefix(slug, clientId)).map(({ key, value }) => {
      const session = readOwnedRecord<StoredSession>(value, slug, clientId)
      if (key !== this.prefix(slug, clientId) + encodeStorageIdentifier(session.id)) {
        throw new Error('Invalid session key')
      }
      return { id: session.id, title: session.title, updatedAt: session.updatedAt }
    })
    // New writes shadow a legacy record of the same id; legacy rows are never rewritten.
    const seen = new Set(current.map((session) => session.id))
    const legacy = this.legacyList(slug, clientId).filter((session) => !seen.has(session.id))
      .map(({ id, title, updatedAt }) => ({ id, title, updatedAt }))
    return [...current, ...legacy].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(
      0,
      100,
    )
  }

  get(slug: string, clientId: ResearchOwner | string, id: string): StoredSession | null {
    const value = this.state.get<unknown>(
      this.prefix(slug, clientId) + encodeStorageIdentifier(id),
      undefined,
    )
    if (value !== undefined) return readOwnedRecord<StoredSession>(value, slug, clientId, id)
    return this.legacyGet(slug, clientId, id) ?? null
  }

  put(slug: string, clientId: ResearchOwner | string, session: StoredSession): void {
    this.get(slug, clientId, session.id)
    this.state.put(
      this.prefix(slug, clientId) + encodeStorageIdentifier(session.id),
      ownedRecord(slug, clientId, session),
    )
  }

  remove(slug: string, clientId: ResearchOwner | string, id: string): void {
    const key = this.prefix(slug, clientId) + encodeStorageIdentifier(id)
    const current = this.state.get<unknown>(key, undefined)
    if (current !== undefined) {
      readOwnedRecord<StoredSession>(current, slug, clientId, id)
      this.state.delete(key)
    }
    const legacy = this.legacyKey(slug, clientId, id)
    if (legacy && this.legacyGet(slug, clientId, id)) this.state.delete(legacy)
  }

  /** Remove every owner's sessions in the portal, current and pre-phase. */
  erase(slug: string): number {
    const plain = legacySegment(slug)
    return this.state.erasePrefix(
      'state',
      'research-v2:' + encodeStorageIdentifier(slug) + ':sessions:',
    ) + this.state.erasePrefix('state', plain && `session:${plain}:`)
  }
}

export class DurableWatchStore implements WatchStoreApi {
  constructor(private readonly state: DurableState) {}
  private storageKey(slug: string): string {
    return 'research-v2:' + encodeStorageIdentifier(slug) + ':watches'
  }
  private read(slug: string): Watch[] {
    const value = this.state.get<unknown>(this.storageKey(slug), undefined)
    if (value !== undefined) return decodeWatchCollection(value, slug)
    // D13: the pre-phase collection is this portal's only when the slug survived sanitisation.
    const portal = legacySegment(slug)
    if (!portal) return []
    return decodeLegacyWatches(this.state.get(`watches:${portal}`, undefined), slug)
  }
  private write(slug: string, entries: Watch[]): void {
    this.state.put(this.storageKey(slug), { v: 2, slug, entries })
  }
  /** Ownerless enumeration is reserved for the internal scheduler. */
  list(slug: string, owner?: ResearchOwner | string): Watch[] {
    if (owner !== undefined) researchOwnerValue(owner)
    return this.read(slug).filter((watch) =>
      owner === undefined || equalResearchOwner(watchOwner(watch), owner)
    )
  }
  add(slug: string, input: ResearchOwner | string, query: string): Watch {
    const owner = researchOwnerValue(input)
    const all = this.read(slug)
    const trimmed = query.trim()
    const mine = all.filter((watch) => equalResearchOwner(watchOwner(watch), owner))
    const existing = mine.find((watch) => watch.query === trimmed)
    if (existing) return existing
    const watch: Watch = {
      id: crypto.randomUUID(),
      clientId: owner.kind === 'anonymous' ? owner.clientId : owner.oid,
      owner,
      query: trimmed,
      createdAt: new Date().toISOString(),
      lastRun: null,
      fingerprint: null,
      changed: false,
    }
    this.write(slug, [
      ...(mine.length >= 50 ? all.filter((watch) => watch !== mine[0]) : all),
      watch,
    ])
    return watch
  }
  /** Ownerless updates are reserved for the internal scheduler. Identity fields are immutable. */
  update(slug: string, id: string, patch: Partial<Watch>, owner?: ResearchOwner | string): void {
    encodeStorageIdentifier(id)
    if (owner !== undefined) researchOwnerValue(owner)
    const all = this.read(slug)
    let changed = false
    const next = all.map((watch) => {
      if (
        watch.id !== id || (owner !== undefined && !equalResearchOwner(watchOwner(watch), owner))
      ) return watch
      changed = true
      return {
        ...watch,
        ...patch,
        id: watch.id,
        clientId: watch.clientId,
        owner: watch.owner,
        createdAt: watch.createdAt,
      }
    })
    if (changed) this.write(slug, next)
  }
  remove(slug: string, owner: ResearchOwner | string, id: string): void {
    encodeStorageIdentifier(id)
    researchOwnerValue(owner)
    const all = this.read(slug)
    const next = all.filter((watch) =>
      !(watch.id === id && equalResearchOwner(watchOwner(watch), owner))
    )
    if (next.length !== all.length) this.write(slug, next)
  }

  /** Remove the portal's watch collection, current and pre-phase. */
  erase(slug: string): number {
    const plain = legacySegment(slug)
    return this.state.eraseKeys([this.storageKey(slug), plain && `watches:${plain}`])
  }
}

export class DurableLinkHealthStore implements LinkHealthStoreApi {
  constructor(private readonly state: DurableState) {}
  list(slug: string): LinkCheck[] {
    return this.state.get(key('linkHealth', slug), [])
  }
  put(slug: string, entry: LinkCheck): void {
    const rows = this.list(slug).filter((row) => row.id !== entry.id)
    if (rows.length >= 10_000) throw new Error('Link review storage limit reached')
    this.state.put(key('linkHealth', slug), [...rows, entry])
  }
  remove(slug: string, id: string): void {
    this.state.put(key('linkHealth', slug), this.list(slug).filter((row) => row.id !== id))
  }
  erase(slug: string): number {
    return this.state.eraseKeys([key('linkHealth', slug)])
  }
}

export class DurableSourceStore implements SourceStoreApi {
  constructor(private readonly state: DurableState) {}

  private storageKey(slug: string): string {
    return key('sources', slug)
  }

  list(slug: string): Source[] {
    return this.state.get(this.storageKey(slug), [])
  }

  summaries(slug: string): SourceSummary[] {
    return this.list(slug).map(({ synced, pages: _pages, ...rest }) => ({
      ...rest,
      itemCount: rest.itemCount ?? synced?.length ?? 0,
    }))
  }

  find(slug: string, id: string): Source | undefined {
    return this.list(slug).find((source) => source.id === id)
  }

  findByUrl(slug: string, url: string): Source | undefined {
    return this.list(slug).find((source) => source.url === url)
  }

  erase(slug: string): number {
    const plain = portalSegment(slug)
    return this.state.eraseKeys([plain && this.storageKey(plain)])
  }

  slugs(): string[] {
    return this.state.list<Source[]>('sources:').map(({ key: storageKey }) =>
      storageKey.slice('sources:'.length)
    )
  }

  add(slug: string, url: string, auto: boolean, maxPages?: number): Source {
    const all = this.list(slug)
    const existing = all.find((source) => source.url === url)
    if (existing) return existing
    const source: Source = {
      id: crypto.randomUUID(),
      url,
      addedAt: new Date().toISOString(),
      lastSync: null,
      lastAdded: 0,
      auto,
      synced: [],
      itemCount: 0,
      lastStatus: undefined,
      lastError: null,
      ...(maxPages ? { maxPages } : {}),
    }
    this.state.put(this.storageKey(slug), [...all, source])
    return source
  }

  update(slug: string, id: string, patch: Partial<Source>): void {
    this.state.put(
      this.storageKey(slug),
      this.list(slug).map((source) => source.id === id ? { ...source, ...patch } : source),
    )
  }

  remove(slug: string, id: string): void {
    this.state.put(
      this.storageKey(slug),
      this.list(slug).filter((source) => source.id !== id),
    )
  }
}

export class DurableInvestigationStore implements InvestigationStoreApi {
  constructor(private readonly state: DurableState) {}

  private prefix(slug: string, clientId: ResearchOwner | string): string {
    return 'research-v2:' + encodeStorageIdentifier(slug) + ':investigations:' +
      encodeResearchOwner(clientId) + ':'
  }

  private storageKey(slug: string, clientId: ResearchOwner | string, id: string): string {
    return this.prefix(slug, clientId) + encodeStorageIdentifier(id)
  }
  private legacyKey(
    slug: string,
    clientId: ResearchOwner | string,
    id: string,
  ): string | undefined {
    const prefix = legacyPrefix('investigation', slug, clientId)
    const segment = legacySegment(id)
    return prefix && segment ? prefix + segment : undefined
  }
  /** A pre-phase record is this anonymous owner's when its raw ids survived the old mapping. */
  private legacyGet(
    slug: string,
    clientId: ResearchOwner | string,
    id: string,
  ): Investigation | undefined {
    const key = this.legacyKey(slug, clientId, id)
    return key ? readLegacyInvestigation(this.state.get<unknown>(key, undefined), id) : undefined
  }
  private legacyList(slug: string, clientId: ResearchOwner | string): Investigation[] {
    const prefix = legacyPrefix('investigation', slug, clientId)
    if (!prefix) return []
    return this.state.list<unknown>(prefix).flatMap(({ key, value }) => {
      const investigation = readLegacyInvestigation(value)
      return investigation && key === prefix + investigation.id ? [investigation] : []
    })
  }

  list(slug: string, clientId: ResearchOwner | string) {
    const summary = (i: Investigation) => ({
      id: i.id,
      name: i.name,
      question: i.question,
      status: i.status,
      updatedAt: i.updatedAt,
      evidenceCount: i.evidence.length,
    })
    const current = this.state.list<unknown>(this.prefix(slug, clientId)).map(({ key, value }) => {
      const i = readOwnedRecord<Investigation>(value, slug, clientId)
      if (key !== this.storageKey(slug, clientId, i.id)) {
        throw new Error('Invalid investigation key')
      }
      return summary(i)
    })
    const seen = new Set(current.map((i) => i.id))
    const legacy = this.legacyList(slug, clientId).filter((i) => !seen.has(i.id)).map(summary)
    return [...current, ...legacy].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }
  get(slug: string, clientId: ResearchOwner | string, id: string): Investigation | null {
    const value = this.state.get<unknown>(this.storageKey(slug, clientId, id), undefined)
    if (value !== undefined) return readOwnedRecord<Investigation>(value, slug, clientId, id)
    return this.legacyGet(slug, clientId, id) ?? null
  }
  private put(slug: string, owner: ResearchOwner | string, value: Investigation): void {
    this.get(slug, owner, value.id)
    this.state.put(this.storageKey(slug, owner, value.id), ownedRecord(slug, owner, value))
  }

  create(
    slug: string,
    clientId: ResearchOwner | string,
    input: { name: string; question?: string },
  ): Investigation {
    const now = new Date().toISOString()
    const investigation: Investigation = {
      id: crypto.randomUUID().replace(/-/g, '').slice(0, 16),
      name: input.name,
      question: input.question ?? '',
      notes: '',
      status: 'active',
      createdAt: now,
      updatedAt: now,
      evidence: [],
      artefacts: [],
    }
    this.put(slug, clientId, investigation)
    return investigation
  }

  update(
    slug: string,
    clientId: ResearchOwner | string,
    id: string,
    patch: Partial<Pick<Investigation, 'name' | 'question' | 'notes' | 'status'>>,
  ): Investigation | null {
    const current = this.get(slug, clientId, id)
    if (!current) return null
    const next = {
      ...current,
      ...(patch.name === undefined ? {} : { name: patch.name }),
      ...(patch.question === undefined ? {} : { question: patch.question }),
      ...(patch.notes === undefined ? {} : { notes: patch.notes }),
      ...(patch.status === undefined ? {} : { status: patch.status }),
      updatedAt: new Date().toISOString(),
    }
    this.put(slug, clientId, next)
    return next
  }

  remove(slug: string, clientId: ResearchOwner | string, id: string): void {
    const key = this.storageKey(slug, clientId, id)
    const current = this.state.get<unknown>(key, undefined)
    if (current !== undefined) {
      readOwnedRecord<Investigation>(current, slug, clientId, id)
      this.state.delete(key)
    }
    const legacy = this.legacyKey(slug, clientId, id)
    if (legacy && this.legacyGet(slug, clientId, id)) this.state.delete(legacy)
  }

  /** Remove every owner's investigations in the portal, current and pre-phase. */
  erase(slug: string): number {
    const plain = legacySegment(slug)
    return this.state.erasePrefix(
      'state',
      'research-v2:' + encodeStorageIdentifier(slug) + ':investigations:',
    ) + this.state.erasePrefix('state', plain && `investigation:${plain}:`)
  }

  addEvidence(
    slug: string,
    clientId: ResearchOwner | string,
    id: string,
    input: Omit<EvidenceItem, 'id' | 'createdAt'>,
  ): EvidenceItem | null {
    const current = this.get(slug, clientId, id)
    if (!current || current.evidence.length >= 500) return null
    const duplicate = current.evidence.find((item) =>
      item.resourceId === input.resourceId && item.passage === input.passage
    )
    if (duplicate) return duplicate
    const item: EvidenceItem = {
      ...input,
      id: crypto.randomUUID().replace(/-/g, '').slice(0, 12),
      createdAt: new Date().toISOString(),
    }
    current.evidence.push(item)
    current.updatedAt = item.createdAt
    this.put(slug, clientId, current)
    return item
  }

  updateEvidence(
    slug: string,
    clientId: ResearchOwner | string,
    id: string,
    evidenceId: string,
    patch: Partial<Pick<EvidenceItem, 'verdict' | 'note' | 'tags'>>,
  ): boolean {
    const current = this.get(slug, clientId, id)
    if (!current) return false
    const index = current.evidence.findIndex((item) => item.id === evidenceId)
    if (index < 0) return false
    current.evidence[index] = {
      ...current.evidence[index]!,
      ...(patch.verdict === undefined ? {} : { verdict: patch.verdict }),
      ...(patch.note === undefined ? {} : { note: patch.note }),
      ...(patch.tags === undefined ? {} : { tags: patch.tags }),
    }
    current.updatedAt = new Date().toISOString()
    this.put(slug, clientId, current)
    return true
  }

  removeEvidence(
    slug: string,
    clientId: ResearchOwner | string,
    id: string,
    evidenceId: string,
  ): void {
    const current = this.get(slug, clientId, id)
    if (!current) return
    current.evidence = current.evidence.filter((item) => item.id !== evidenceId)
    current.updatedAt = new Date().toISOString()
    this.put(slug, clientId, current)
  }

  addArtefact(
    slug: string,
    clientId: ResearchOwner | string,
    id: string,
    input: { kind: string; title: string; data: unknown },
  ): InvestigationArtefact | null {
    const current = this.get(slug, clientId, id)
    if (!current || current.artefacts.length >= 100) return null
    const artefact: InvestigationArtefact = {
      ...input,
      id: crypto.randomUUID().replace(/-/g, '').slice(0, 12),
      createdAt: new Date().toISOString(),
    }
    current.artefacts.push(artefact)
    current.updatedAt = artefact.createdAt
    this.put(slug, clientId, current)
    return artefact
  }
}

export class DurableSuggestionStore implements SuggestionStoreApi {
  constructor(private readonly state: DurableState) {}

  list(slug: string): Suggestion[] {
    return this.state.get(key('suggestions', slug), [])
  }

  erase(slug: string): number {
    const plain = portalSegment(slug)
    return this.state.eraseKeys([plain && key('suggestions', plain)])
  }

  replacePending(slug: string, fresh: Suggestion[]): Suggestion[] {
    const kept = this.list(slug).filter((suggestion) => suggestion.status !== 'pending').slice(-40)
    const next = [...fresh, ...kept]
    this.state.put(key('suggestions', slug), next)
    return next
  }

  setStatus(
    slug: string,
    id: string,
    status: 'implemented' | 'ignored',
  ): Suggestion | null {
    const all = this.list(slug)
    const found = all.find((suggestion) => suggestion.id === id)
    if (!found) return null
    found.status = status
    this.state.put(key('suggestions', slug), all)
    return found
  }
}

export class DurableEnrichmentStore implements EnrichmentStoreApi {
  constructor(private readonly state: DurableState) {}

  private migrateLegacy(slug: string): void {
    const legacyKey = key('enrichments', slug)
    const legacy = this.state.get<EnrichmentRecords>(legacyKey, {})
    if (Object.keys(legacy).length > 0) {
      this.state.localMutation('enrichments.migrateLegacy', [slug], () => {
        this.state.importEnrichments(slug, legacy, 'skip')
        this.state.delete(legacyKey)
      })
    }
  }

  get(
    slug: string,
    resourceId: string,
    schemaId = DEFAULT_RESEARCH_ENRICHMENT.id,
  ): Enrichment | undefined {
    return this.state.enrichment(slug, schemaId, resourceId) ??
      this.state.get<EnrichmentRecords>(key('enrichments', slug), {})[schemaId]?.[resourceId]
  }

  forAgent(slug: string, schemaId = DEFAULT_RESEARCH_ENRICHMENT.id): Record<string, Enrichment> {
    return {
      ...this.state.get<EnrichmentRecords>(key('enrichments', slug), {})[schemaId],
      ...this.state.enrichmentsForAgent(slug, schemaId),
    }
  }

  put(slug: string, resourceId: string, enrichment: Enrichment, complete?: () => void): void {
    const write = () => {
      this.migrateLegacy(slug)
      this.state.putEnrichment(slug, resourceId, enrichment)
      complete?.()
    }
    if (complete) this.state.completeEnrichmentMutation(write)
    else write()
  }

  count(slug: string, schemaId = DEFAULT_RESEARCH_ENRICHMENT.id): number {
    return Object.keys(this.forAgent(slug, schemaId)).length
  }

  /** Whether any agent keeps an enrichment, in a row or a pre-table record, for this resource. */
  holdsResource(slug: string, resourceId: string): boolean {
    const legacy = this.state.get<EnrichmentRecords>(key('enrichments', slug), {})
    return this.state.hasEnrichmentsFor(slug, resourceId) ||
      Object.values(legacy).some((bucket) => Object.hasOwn(bucket ?? {}, resourceId))
  }

  /**
   * Remove every agent's enrichment for a deleted resource, including its cached suggested
   * questions, and count them. A pre-table record is moved into the table first, so nothing of
   * the resource survives there. Running it again removes nothing.
   */
  forgetResource(slug: string, resourceId: string): number {
    this.migrateLegacy(slug)
    return this.state.deleteEnrichmentsFor(slug, resourceId)
  }

  exportRecords(slug: string): EnrichmentRecords {
    const legacy = this.state.get<EnrichmentRecords>(key('enrichments', slug), {})
    const current = this.state.enrichmentRecords(slug)
    const records: EnrichmentRecords = {}
    for (const schemaId of new Set([...Object.keys(legacy), ...Object.keys(current)])) {
      records[schemaId] = { ...legacy[schemaId], ...current[schemaId] }
    }
    return records
  }

  importRecords(
    slug: string,
    records: EnrichmentRecords,
    collision: EnrichmentCollisionPolicy,
  ): EnrichmentImportResult {
    this.migrateLegacy(slug)
    return this.state.importEnrichments(slug, records, collision)
  }

  /** Remove the portal's enrichment rows and any pre-table record. */
  erase(slug: string): number {
    const plain = portalSegment(slug)
    return this.state.eraseTenantRows('enrichment_records', slug) +
      this.state.eraseKeys([plain && key('enrichments', plain)])
  }
}

export class DurableKgProposalStore implements KgProposalStoreApi {
  constructor(private readonly state: DurableState) {}

  get(slug: string): KgProposal | undefined {
    const parsed = KgProposalSchema.safeParse(
      this.state.get<Record<string, unknown>>('kg-proposals', {})[slug],
    )
    return parsed.success ? parsed.data : undefined
  }

  set(slug: string, proposal: KgProposal): void {
    const all = this.state.get<Record<string, unknown>>('kg-proposals', {})
    all[slug] = proposal
    this.state.put('kg-proposals', all)
  }

  /** Remove the portal's proposal, including one stored in a shape this store cannot read. */
  erase(slug: string): number {
    const all = this.state.get<Record<string, unknown>>('kg-proposals', {})
    if (!Object.hasOwn(all, slug)) return 0
    delete all[slug]
    this.state.put('kg-proposals', all)
    return 1
  }
}

export class DurableBrandingStore implements BrandingAssetStore {
  constructor(private readonly state: DurableState) {}

  get(slug: string, kind: BrandingKind): BrandingAsset | null {
    return this.state.getAsset(key('branding', slug, kind))
  }

  put(slug: string, kind: BrandingKind, asset: BrandingAsset): void {
    this.state.putAsset(key('branding', slug, kind), asset)
  }

  remove(slug: string, kind: LayoutImageKind): boolean {
    return this.state.deleteAsset(key('branding', slug, kind))
  }

  images(slug: string): { name: string; version: string }[] {
    const prefix = `${key('branding', slug)}:image-`
    return this.state.assetVersions(prefix).map((row) => ({
      name: row.key.slice(prefix.length),
      version: row.version,
    }))
  }

  /** Remove every uploaded asset of the portal: logo, hero image, fonts and layout images. */
  erase(slug: string): number {
    const plain = portalSegment(slug)
    return this.state.erasePrefix('branding_assets', plain && `${key('branding', plain)}:`)
  }
}

export class DurableMcpKeyStore implements McpKeyStoreApi {
  constructor(private readonly state: DurableState) {}

  private storageKey(slug: string): string {
    return key('mcp-keys', KeyPortalSlugSchema.parse(slug))
  }

  list(slug: string): ScopedKeyRecord[] {
    return decodeScopedKeyRecords(this.state.get<unknown>(this.storageKey(slug), []), slug)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }

  findByHash(slug: string, hash: string): ScopedKeyRecord | undefined {
    return this.list(slug).find((record) => record.hash === hash)
  }

  findByPrefix(slug: string, prefix: string): ScopedKeyRecord | undefined {
    return this.list(slug).find((record) => record.prefix === prefix)
  }

  add(input: McpKeyRecord | ScopedKeyRecord): void {
    const record = migrateLegacyKeyRecord(input)
    const all = decodeScopedKeyRecords([...this.list(record.tenant), record], record.tenant)
    this.state.put(this.storageKey(record.tenant), all)
  }

  revoke(slug: string, id: string, revokedAt: string): boolean {
    KeyTimeSchema.parse(revokedAt)
    const all = this.list(slug)
    const found = all.find((record) => record.id === id)
    if (!found) return false
    if (!found.revokedAt) {
      found.revokedAt = revokedAt
      // A revoked key reaches nothing, so it keeps no estate, and releases before estates can
      // read its record again.
      delete found.estate
    }
    this.state.put(this.storageKey(slug), all)
    return true
  }

  erase(slug: string): number {
    return KeyPortalSlugSchema.safeParse(slug).success
      ? this.state.eraseKeys([this.storageKey(slug)])
      : 0
  }
}

/**
 * Intent-routing decisions per tenant in their own table: one append and
 * one trim per decision, never a rewrite of the whole history.
 */
export class DurableRoutingLog implements RoutingLogApi {
  /** Rows kept per tenant: the evaluation set the admin Routing panel reads. */
  static readonly KEEP = 5_000

  constructor(
    private readonly state: DurableState,
    private readonly keep: number = DurableRoutingLog.KEEP,
  ) {}

  record(slug: string, entry: RoutingRecord): void {
    this.state.appendRouting(slug, entry, this.keep)
  }

  recent(slug: string, limit = 50): RoutingRecord[] {
    return this.state.routingRecords<RoutingRecord>(slug, limit)
  }

  erase(slug: string): number {
    return this.state.eraseTenantRows('routing_records', slug)
  }

  summary(
    slug: string,
  ): { total: number; byIntent: Record<string, number>; byStage: Record<string, number> } {
    const byIntent: Record<string, number> = {}
    const byStage: Record<string, number> = {}
    const rows = this.state.routingRecords<RoutingRecord>(slug, this.keep)
    for (const r of rows) {
      byIntent[r.intent] = (byIntent[r.intent] ?? 0) + 1
      byStage[r.stage] = (byStage[r.stage] ?? 0) + 1
    }
    return { total: rows.length, byIntent, byStage }
  }
}

export interface DurableStores extends RbacStores {
  portalBackup: PortalBackupStore
  duplicates: DuplicateReviewStore
  evaluations: EvaluationStore
  lifecycle: PortalLifecycleStore
  localMutations: LocalMutationScope
  /** One SQLite transaction around a whole portal erasure, audited as `erasure.erase`. */
  erasureTransaction: ErasureTransaction
  rbac: RbacState
  bindings: DurableBindingStore
  tenants: DurableTenantStore
  answerRecords: AnswerRecordStore
  insights: DurableInsightsStore
  feedback: DurableFeedbackStore
  siteFeedback: DurableSiteFeedbackStore
  sessions: DurableSessionsStore
  watches: DurableWatchStore
  linkHealth: DurableLinkHealthStore
  sources: DurableSourceStore
  investigations: DurableInvestigationStore
  suggestions: DurableSuggestionStore
  enrichments: DurableEnrichmentStore
  kgProposals: DurableKgProposalStore
  branding: DurableBrandingStore
  mcpKeys: DurableMcpKeyStore
  routing: DurableRoutingLog
}

/**
 * `now` is the runtime's one clock for the stores that age records out, so a caller with its own
 * clock (a test, a replay) keeps writes and retention on the same time.
 */
export function durableStores(
  state: DurableState,
  env: Record<string, string | undefined>,
  now: () => number = Date.now,
): DurableStores {
  return {
    portalBackup: durablePortalBackup(state),
    duplicates: state.auditedStore('duplicates', new DuplicateReviewStore(state.rbacDatabase)),
    evaluations: state.auditedStore('evaluations', new EvaluationStore(state.rbacDatabase)),
    lifecycle: state.auditedStore('lifecycle', new PortalLifecycleStore(state)),
    localMutations: state.localMutations,
    erasureTransaction: (slug, work) => state.atomically('erasure.erase', [slug], work),
    rbac: state.rbac,
    audit: state.rbac.audit,
    assignments: state.rbac.assignments,
    locks: state.rbac.locks,
    bindings: new DurableBindingStore(state, env),
    tenants: state.auditedStore(
      'tenants',
      new DurableTenantStore(
        state,
        getPlatformDomain(env.PLATFORM_DOMAIN),
        reservedHostnames(env),
        showcasePortals(env),
      ),
    ),
    answerRecords: state.auditedStore('answerRecords', new AnswerRecordStore(state, now)),
    insights: state.auditedStore('insights', new DurableInsightsStore(state)),
    feedback: state.auditedStore('feedback', new DurableFeedbackStore(state, now)),
    siteFeedback: state.auditedStore('siteFeedback', new DurableSiteFeedbackStore(state, now)),
    sessions: state.auditedStore('sessions', new DurableSessionsStore(state)),
    watches: state.auditedStore('watches', new DurableWatchStore(state)),
    linkHealth: state.auditedStore('linkHealth', new DurableLinkHealthStore(state)),
    sources: state.auditedStore('sources', new DurableSourceStore(state)),
    investigations: state.auditedStore('investigations', new DurableInvestigationStore(state)),
    suggestions: state.auditedStore('suggestions', new DurableSuggestionStore(state)),
    enrichments: state.auditedStore('enrichments', new DurableEnrichmentStore(state)),
    kgProposals: state.auditedStore('kgProposals', new DurableKgProposalStore(state)),
    branding: state.auditedStore('branding', new DurableBrandingStore(state)),
    mcpKeys: state.auditedStore('mcpKeys', new DurableMcpKeyStore(state)),
    routing: state.auditedStore('routing', new DurableRoutingLog(state)),
  }
}
