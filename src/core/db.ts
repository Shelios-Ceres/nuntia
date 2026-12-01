import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensureNuntiaDirs, isRemoteOrDevicePath } from "./paths.js";
import { assertSafeId } from "./validate.js";
import { sha256Text } from "./envelope.js";
import { formatQualifiedAlias, parseAgentAddress } from "./address.js";
import {
  AGENT_KINDS,
  CLAUDE_PERMISSION_MODES,
  HEADLESS_DEFERRED_PREFIX,
  HEADLESS_SKIPPED_PREFIX,
  LEGACY_HEADLESS_DEFERRED_PREFIX,
  TARGET_INACTIVE_PREFIX,
  isAgentKind,
  isClaudePermissionMode,
  isReasoningEffort,
  REASONING_EFFORTS,
  type AgentKind,
  type Attachment,
  type ClaudePermissionMode,
  type DeliveryLogEntry,
  type DeliveryMode,
  type Message,
  type MessageStatus,
  type Peer,
  type PeerStatus,
  type ProjectRecord,
  type ReasoningEffort,
  type SpawnRequest,
  type SpawnStatus,
  type Thread,
  type UpsertPeerInput,
} from "./types.js";

export { formatQualifiedAlias, parseAgentAddress } from "./address.js";

export function canonicalPeerId(agentKind: AgentKind, nativeId: string): string {
  return `${agentKind}:${nativeId}`;
}

export function parseCanonicalPeerId(
  raw: string,
): { agent_kind: AgentKind; native_id: string } | null {
  const trimmed = raw.trim().replace(/^@+/, "");
  const idx = trimmed.indexOf(":");
  if (idx <= 0) return null;
  const prefix = trimmed.slice(0, idx).toLowerCase();
  const rest = trimmed.slice(idx + 1);
  if (!rest || !isAgentKind(prefix)) return null;
  return { agent_kind: prefix, native_id: rest };
}

function nowIso(): string {
  return new Date().toISOString();
}

function generateId(prefix: string): string {
  const ts = Date.now().toString(36).padStart(9, "0");
  const rand = crypto.randomBytes(6).toString("hex");
  return `${prefix}_${ts}_${rand}`;
}

/** 转义 LIKE 里的 %、_ 和转义符本身，配合 ESCAPE '\\' 使用，让前缀匹配只做字面匹配。 */
function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

function sanitizeSegment(raw: string, fallback = "session"): string {
  const cleaned = raw
    .trim()
    .replace(/^@+/, "")
    .replace(/[\\/]+/g, "-")
    .replace(/[^\p{L}\p{N}_:.-]+/gu, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || fallback;
}

function pathStillExists(p: string): boolean {
  // L3：不对远程路径做文件系统访问；按“还在”处理，项目路径保持不变（M2 偏保守）
  if (isRemoteOrDevicePath(p)) return true;
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

export function deriveProjectName(
  workspacePath?: string | null,
  cwd?: string | null,
  explicit?: string | null,
): string {
  if (explicit && explicit.trim().length > 0) {
    return sanitizeSegment(explicit, "global");
  }
  const source = workspacePath?.trim() || cwd?.trim();
  if (source) {
    const trimmed = source.replace(/[\\/]+$/, "");
    const base = path.basename(trimmed);
    if (base && base !== "." && base !== "..") {
      return sanitizeSegment(base, "global");
    }
  }
  return "global";
}

/**
 * peers 表的唯一约束带 agent_kind：同一项目里不同 agent 可以用同一个别名，同一 agent 内仍然唯一。
 *
 * DDL 里那行注释不能删。0.1.x 的旧代码打开库时，靠 `sqlite_master.sql` 里有没有
 * `UNIQUE(project_lower, alias_lower)` 这个子串判断要不要迁移；没有它，旧代码会把表迁回旧约束，
 * 碰到跨 agent 的同名行还会直接报错。SQLite 会把注释原样存进 `sqlite_master.sql`。
 */
const PEERS_UNIQUE_CLAUSE = "UNIQUE(project_lower, agent_kind, alias_lower)";

function peersTableDdl(tableName: string, ifNotExists: boolean): string {
  return `
      CREATE TABLE ${ifNotExists ? "IF NOT EXISTS " : ""}${tableName} (
        peer_id TEXT PRIMARY KEY,
        agent_kind TEXT NOT NULL,
        native_id TEXT NOT NULL,
        project_name TEXT NOT NULL DEFAULT 'global',
        project_lower TEXT NOT NULL DEFAULT 'global',
        alias TEXT NOT NULL,
        alias_lower TEXT NOT NULL,
        topic TEXT,
        role TEXT,
        summary TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        workspace_path TEXT,
        cwd TEXT,
        model TEXT,
        last_user_input TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        ${PEERS_UNIQUE_CLAUSE}
        -- legacy-compat marker for nuntia <= 0.1.x, do not remove: UNIQUE(project_lower, alias_lower)
      );`;
}

/**
 * 跨 agent 同名的闸门：这个唯一索引在，就由数据库保证“项目内别名唯一”（和 0.1.x 一样）；
 * 删掉它，不同 agent 才能用同一个别名。新建库和迁移时都会建上它，默认关闸。
 * 用索引而不是开关：并发注册时也由数据库拒绝跨 agent 同名；库里已有同名时重建索引会失败，正好拦住“开过再关”。
 */
const PEERS_STRICT_ALIAS_INDEX = "idx_peers_project_alias_strict";
const CREATE_PEERS_STRICT_ALIAS_INDEX = `CREATE UNIQUE INDEX IF NOT EXISTS ${PEERS_STRICT_ALIAS_INDEX} ON peers(project_lower, alias_lower);`;

/** 0.1.x 及之后 peers 表的全部列。迁移遇到不认识的列就不动表，免得丢数据。 */
const PEERS_KNOWN_COLUMNS = new Set([
  "peer_id", "agent_kind", "native_id", "project_name", "project_lower", "alias", "alias_lower",
  "topic", "role", "summary", "tags_json", "workspace_path", "cwd", "model", "last_user_input",
  "status", "created_at", "last_seen_at", "metadata_json",
]);

function isSqliteBusy(err: unknown): boolean {
  const e = err as { errcode?: number; message?: string } | null;
  const code = typeof e?.errcode === "number" ? e.errcode & 0xff : -1;
  return code === 5 || code === 6 || /database is locked|SQLITE_BUSY/i.test(String(e?.message ?? ""));
}

function deriveTopicFromInput(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/@\[[^\]]+\]\s*/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.length > 120 ? `${cleaned.slice(0, 117)}...` : cleaned;
}

function defaultAliasBase(agentKind: AgentKind): string {
  if (agentKind === "antigravity") return "agy";
  return agentKind;
}

const ARCHIVE_SUFFIX_RE = /-archived?(?:-\d+)?$/i;

export function isInactivePeerStatus(status: unknown): status is "archived" | "gone" {
  return status === "archived" || status === "gone";
}

export function isArchiveSuffixedAlias(alias: string): boolean {
  return ARCHIVE_SUFFIX_RE.test(alias.trim());
}

export function isDefaultAutoAlias(alias: string, agentKind: AgentKind): boolean {
  const base = defaultAliasBase(agentKind);
  return new RegExp(`^${base}-\\d+$`, "i").test(alias.trim());
}

export function stripArchiveSuffix(alias: string): string {
  const trimmed = alias.trim();
  const stripped = trimmed.replace(ARCHIVE_SUFFIX_RE, "");
  return stripped.length > 0 ? stripped : trimmed;
}

export interface AliasReleaseCandidate {
  peer: Peer;
  from_alias: string;
  from_qualified_alias: string;
  to_alias: string;
  to_qualified_alias: string;
}

export interface ReleasedPeerAlias {
  peer_id: string;
  agent_kind: AgentKind;
  project_name: string;
  status: "archived" | "gone";
  from_alias: string;
  from_qualified_alias: string;
  to_alias: string;
  to_qualified_alias: string;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class NuntiaStore {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly blobsDir: string;

  constructor(options?: { dbPath?: string; blobsDir?: string }) {
    const dirs = ensureNuntiaDirs();
    this.dbPath = options?.dbPath ?? dirs.dbPath;
    this.blobsDir = options?.blobsDir ?? dirs.blobsDir;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    fs.mkdirSync(this.blobsDir, { recursive: true });

    this.db = new DatabaseSync(this.dbPath);
    // busy_timeout 要最先设：多个进程同时首次打开时，journal_mode 切换也要等锁
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
  }

  close(): void {
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      ${peersTableDdl("peers", true)}

      CREATE INDEX IF NOT EXISTS idx_peers_agent_native
        ON peers(agent_kind, native_id);
      CREATE INDEX IF NOT EXISTS idx_peers_last_seen
        ON peers(last_seen_at DESC);

      CREATE TABLE IF NOT EXISTS threads (
        thread_id TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        msg_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        reply_to_msg_id TEXT,
        from_peer_id TEXT NOT NULL,
        to_peer_id TEXT NOT NULL,
        delivery_mode TEXT NOT NULL DEFAULT 'wake',
        subject TEXT NOT NULL,
        body_verbatim TEXT NOT NULL,
        body_sha256 TEXT NOT NULL,
        blob_path TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        requires_reply INTEGER NOT NULL DEFAULT 0,
        expects_ack INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'queued',
        ack_note TEXT,
        delivery_attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        hop_count INTEGER NOT NULL DEFAULT 0,
        loop_guard_triggered INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        delivered_at TEXT,
        acked_at TEXT,
        replied_at TEXT,
        FOREIGN KEY (thread_id) REFERENCES threads(thread_id)
      );

      CREATE INDEX IF NOT EXISTS idx_messages_to_status
        ON messages(to_peer_id, status, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_messages_thread
        ON messages(thread_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS delivery_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        msg_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        outcome TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_delivery_log_msg
        ON delivery_log(msg_id, id ASC);

      CREATE TABLE IF NOT EXISTS projects (
        project_lower TEXT NOT NULL,
        agent_kind TEXT NOT NULL DEFAULT 'antigravity',
        project_name TEXT NOT NULL,
        native_project_id TEXT NOT NULL,
        workspace_path TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (agent_kind, project_lower)
      );

      CREATE TABLE IF NOT EXISTS spawn_requests (
        spawn_id TEXT PRIMARY KEY,
        from_peer_id TEXT NOT NULL,
        agent_kind TEXT NOT NULL DEFAULT 'antigravity',
        project_name TEXT NOT NULL,
        native_project_id TEXT NOT NULL,
        workspace_path TEXT,
        alias TEXT,
        role TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        title TEXT,
        provider TEXT,
        model TEXT,
        effort TEXT,
        permission_mode TEXT,
        msg_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        result_peer_id TEXT,
        result_native_id TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_spawn_requests_status
        ON spawn_requests(agent_kind, status, created_at ASC);
    `);

    this.migratePeersTableIfNeeded();
    this.ensureAliasGateIndexIfClosed();
    this.migrateSpawnRequestsIfNeeded();
    this.migrateMessagesIfNeeded();

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_peers_project_alias
        ON peers(project_lower, alias_lower);
      CREATE INDEX IF NOT EXISTS idx_peers_alias_lower
        ON peers(alias_lower);
    `);
  }

  /**
   * 把旧的 peers 表重建成当前结构，不丢行：
   * - v0.1.0：别名全局唯一，没有 project_name、topic；
   * - v0.1.x：UNIQUE(project_lower, alias_lower)，不同 agent 不能同名；
   * - 当前：UNIQUE(project_lower, agent_kind, alias_lower)。
   * 判断和读行都放在 BEGIN IMMEDIATE 之后，两个进程同时打开库时，后到的那个会看到已经迁好的表并直接退出。
   */
  private peersTableNeedsMigration(): boolean {
    const info = this.db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'peers'`)
      .get() as { sql?: string } | undefined;
    const ddl = info?.sql ?? "";
    return (
      !ddl.includes("project_name") ||
      !ddl.includes("topic") ||
      !ddl.includes(PEERS_UNIQUE_CLAUSE)
    );
  }

  private migratePeersTableIfNeeded(): void {
    if (!this.peersTableNeedsMigration()) return;

    const columns = (
      this.db.prepare(`SELECT name FROM pragma_table_info('peers')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    const unknown = columns.filter((c) => !PEERS_KNOWN_COLUMNS.has(c));
    if (unknown.length > 0) {
      // 不认识的列说明是更新或别处改过的表；不迁移，按旧约束继续用（关闸语义和旧表一致）
      return;
    }

    try {
      this.db.exec("BEGIN IMMEDIATE;");
    } catch (err) {
      // 别的进程长时间持有写锁：这次先不迁移，下次打开再迁。旧表的语义和关闸时一致，不影响功能。
      if (isSqliteBusy(err)) return;
      throw err;
    }
    try {
      if (!this.peersTableNeedsMigration()) {
        this.db.exec("COMMIT;");
        return;
      }

      const existingRows = this.db
        .prepare(`SELECT * FROM peers`)
        .all() as Record<string, unknown>[];

      this.db.exec(`DROP TABLE IF EXISTS peers_v2;`);
      this.db.exec(peersTableDdl("peers_v2", false));

      const insertStmt = this.db.prepare(`
        INSERT INTO peers_v2 (
          peer_id, agent_kind, native_id, project_name, project_lower,
          alias, alias_lower, topic, role, summary, tags_json,
          workspace_path, cwd, model, last_user_input, status,
          created_at, last_seen_at, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const r of existingRows) {
        const ws = r.workspace_path == null ? null : String(r.workspace_path);
        const cwd = r.cwd == null ? null : String(r.cwd);
        const explicitProj = r.project_name == null ? null : String(r.project_name);
        const proj = deriveProjectName(ws, cwd, explicitProj);
        const alias = String(r.alias);
        const lastInput = r.last_user_input == null ? null : String(r.last_user_input);
        const topic =
          r.topic != null && String(r.topic).trim().length > 0
            ? String(r.topic)
            : deriveTopicFromInput(lastInput);

        insertStmt.run(
          String(r.peer_id),
          String(r.agent_kind),
          String(r.native_id),
          proj,
          proj.toLowerCase(),
          alias,
          alias.toLowerCase(),
          topic,
          r.role == null ? null : String(r.role),
          r.summary == null ? null : String(r.summary),
          String(r.tags_json ?? "[]"),
          ws,
          cwd,
          r.model == null ? null : String(r.model),
          lastInput,
          String(r.status ?? "active"),
          String(r.created_at),
          String(r.last_seen_at),
          String(r.metadata_json ?? "{}"),
        );
      }

      this.db.exec(`
        DROP TABLE peers;
        ALTER TABLE peers_v2 RENAME TO peers;
        CREATE INDEX IF NOT EXISTS idx_peers_agent_native
          ON peers(agent_kind, native_id);
        CREATE INDEX IF NOT EXISTS idx_peers_project_alias
          ON peers(project_lower, alias_lower);
        CREATE INDEX IF NOT EXISTS idx_peers_alias_lower
          ON peers(alias_lower);
        CREATE INDEX IF NOT EXISTS idx_peers_last_seen
          ON peers(last_seen_at DESC);
      `);
      // 迁移后默认关闸：旧表本来就是项目内唯一，这里一定建得上
      this.db.exec(CREATE_PEERS_STRICT_ALIAS_INDEX);
      this.db.exec("COMMIT;");
    } catch (err) {
      if ((this.db as { isTransaction?: boolean }).isTransaction !== false) {
        try {
          this.db.exec("ROLLBACK;");
        } catch {
          // SQLite 已经自动回滚时 ROLLBACK 会报错，保留原始错误
        }
      }
      throw err;
    }
  }

  /** 只加列，不改已有列的语义：旧版代码打开同一个库时照常工作。 */
  private migrateMessagesIfNeeded(): void {
    const hasClaimedAt = (): boolean =>
      (
        this.db.prepare(`PRAGMA table_info(messages)`).all() as Array<{ name?: string }>
      ).some((c) => c.name === "claimed_at");
    if (hasClaimedAt()) return;
    try {
      this.db.exec(`ALTER TABLE messages ADD COLUMN claimed_at TEXT;`);
    } catch (err) {
      // 并发进程可能同时迁移：列已经存在就算成功
      if (!hasClaimedAt()) throw err;
    }
  }

  private migrateSpawnRequestsIfNeeded(): void {
    const cols = this.db
      .prepare(`PRAGMA table_info(spawn_requests)`)
      .all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === "provider")) {
      this.db.exec(`ALTER TABLE spawn_requests ADD COLUMN provider TEXT;`);
    }
    if (!cols.some((c) => c.name === "effort")) {
      this.db.exec(`ALTER TABLE spawn_requests ADD COLUMN effort TEXT;`);
    }
    if (!cols.some((c) => c.name === "permission_mode")) {
      this.db.exec(`ALTER TABLE spawn_requests ADD COLUMN permission_mode TEXT;`);
    }
  }

  private rowToPeer(row: Record<string, unknown>): Peer {
    const projectName = String(row.project_name || "global");
    const alias = String(row.alias);
    const agentKind = String(row.agent_kind) as AgentKind;
    return {
      peer_id: String(row.peer_id),
      agent_kind: agentKind,
      native_id: String(row.native_id),
      project_name: projectName,
      alias,
      qualified_alias: formatQualifiedAlias(projectName, alias, agentKind),
      topic: row.topic == null ? null : String(row.topic),
      role: row.role == null ? null : String(row.role),
      summary: row.summary == null ? null : String(row.summary),
      tags: parseJsonSafe<string[]>(row.tags_json as string, []),
      workspace_path: row.workspace_path == null ? null : String(row.workspace_path),
      cwd: row.cwd == null ? null : String(row.cwd),
      model: row.model == null ? null : String(row.model),
      last_user_input: row.last_user_input == null ? null : String(row.last_user_input),
      status: String(row.status) as PeerStatus,
      created_at: String(row.created_at),
      last_seen_at: String(row.last_seen_at),
      metadata: parseJsonSafe<Record<string, unknown>>(row.metadata_json as string, {}),
    };
  }

  private rowToMessage(row: Record<string, unknown>): Message {
    return {
      msg_id: String(row.msg_id),
      thread_id: String(row.thread_id),
      reply_to_msg_id: row.reply_to_msg_id == null ? null : String(row.reply_to_msg_id),
      from_peer_id: String(row.from_peer_id),
      to_peer_id: String(row.to_peer_id),
      delivery_mode: String(row.delivery_mode) as DeliveryMode,
      subject: String(row.subject),
      body_verbatim: String(row.body_verbatim),
      body_sha256: String(row.body_sha256),
      blob_path: String(row.blob_path),
      attachments: parseJsonSafe<Attachment[]>(row.attachments_json as string, []),
      requires_reply: Number(row.requires_reply) === 1,
      expects_ack: Number(row.expects_ack) === 1,
      status: String(row.status) as MessageStatus,
      ack_note: row.ack_note == null ? null : String(row.ack_note),
      delivery_attempts: Number(row.delivery_attempts ?? 0),
      last_error: row.last_error == null ? null : String(row.last_error),
      hop_count: Number(row.hop_count ?? 0),
      loop_guard_triggered: Number(row.loop_guard_triggered) === 1,
      created_at: String(row.created_at),
      delivered_at: row.delivered_at == null ? null : String(row.delivered_at),
      acked_at: row.acked_at == null ? null : String(row.acked_at),
      replied_at: row.replied_at == null ? null : String(row.replied_at),
    };
  }

  /**
   * 闸门状态只认显式记录：nuntia_meta 里 agent_scoped_aliases = 'on'，并且 peers 表已经是新结构。
   * 其余情况（新库、刚迁移、迁移被跳过、建索引被打断）一律算关着。nuntia_meta 只在开关闸时才建，打开库不需要写锁。
   */
  isAgentScopedAliasesEnabled(): boolean {
    if (this.peersTableNeedsMigration()) return false;
    const hasMeta = this.db
      .prepare(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'nuntia_meta'`)
      .get();
    if (!hasMeta) return false;
    const row = this.db
      .prepare(`SELECT value FROM nuntia_meta WHERE key = 'agent_scoped_aliases'`)
      .get() as { value?: string } | undefined;
    return row?.value === "on";
  }

  /**
   * 关闸时，保证项目内唯一的索引存在，由数据库兜底拒绝跨 agent 同名（包括并发注册的竞态）。
   * 每次打开库都检查：索引已在时 CREATE ... IF NOT EXISTS 不写库。
   * 建不上（库里已有同名，或拿不到写锁）就先跳过：应用层仍按项目内唯一判重，下次打开再试。
   */
  private ensureAliasGateIndexIfClosed(): void {
    if (this.peersTableNeedsMigration() || this.isAgentScopedAliasesEnabled()) return;
    // 索引已在：不用拿写锁
    const hasIndex = this.db
      .prepare(`SELECT 1 AS x FROM sqlite_master WHERE type = 'index' AND name = ?`)
      .get(PEERS_STRICT_ALIAS_INDEX);
    if (hasIndex) return;
    try {
      this.db.exec("BEGIN IMMEDIATE;");
    } catch {
      // 拿不到写锁：下次打开再试
      return;
    }
    try {
      // 拿到写锁后重新读一次闸门：开闸（setAgentScopedAliasesEnabled）可能刚在另一个进程里提交，
      // 这时再建严格索引会把刚删掉的索引又建回来，把合法的跨 agent 同名挡住。
      if (!this.peersTableNeedsMigration() && !this.isAgentScopedAliasesEnabled()) {
        this.db.exec(CREATE_PEERS_STRICT_ALIAS_INDEX);
      }
      this.db.exec("COMMIT;");
    } catch {
      // 库里已有同名等：先跳过，见上
      if (this.db.isTransaction) {
        try {
          this.db.exec("ROLLBACK;");
        } catch {
          // 已自动回滚
        }
      }
    }
  }

  private writeAliasGateFlag(value: "on" | "off"): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS nuntia_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`);
    this.db
      .prepare(
        `INSERT INTO nuntia_meta (key, value, updated_at) VALUES ('agent_scoped_aliases', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(value, nowIso());
  }

  /**
   * 开闸：记下 on 并删掉项目内唯一的索引。关闸：库里有跨 agent 同名时拒绝并列出同名组，否则重建索引、记下 off。
   * 只能在所有宿主都升级并重启之后开闸（CLI 会先检查已安装的副本）。
   */
  setAgentScopedAliasesEnabled(enabled: boolean): void {
    if (enabled && this.peersTableNeedsMigration()) {
      throw new Error(
        "The peers table has not been migrated to agent-scoped aliases yet (another process held the lock, or the table has unknown columns). Reopen Nuntia and retry.",
      );
    }
    if (!enabled) {
      const dups = this.db
        .prepare(
          `SELECT project_name, alias, group_concat(peer_id, ', ') AS peers FROM peers
           GROUP BY project_lower, alias_lower HAVING COUNT(*) > 1`,
        )
        .all() as Array<{ project_name: string; alias: string; peers: string }>;
      if (dups.length > 0) {
        throw new Error(
          `Cannot turn agent-scoped aliases off: these peers share an alias within a project. Rename them first: ${dups
            .map((d) => `${d.project_name}/${d.alias} -> ${d.peers}`)
            .join("; ")}`,
        );
      }
    }
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      if (enabled) {
        this.writeAliasGateFlag("on");
        this.db.exec(`DROP INDEX IF EXISTS ${PEERS_STRICT_ALIAS_INDEX};`);
      } else {
        if (!this.peersTableNeedsMigration()) this.db.exec(CREATE_PEERS_STRICT_ALIAS_INDEX);
        this.writeAliasGateFlag("off");
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // 已自动回滚
      }
      throw err;
    }
  }

  /**
   * 只做精确匹配的地址解析，给“确认身份”的入口用（注册、识别发件人）：
   * 前缀匹配在这里会把别人的记录认成自己，进而被改写。
   */
  resolveAddressExact(address: string): Peer | null {
    const stripped = address.trim().replace(/^@+/, "");
    const addressed = parseAgentAddress(stripped);
    let rows: Record<string, unknown>[];
    if (addressed) {
      rows = this.db
        .prepare(
          `SELECT * FROM peers WHERE project_lower = ? AND agent_kind = ? AND alias_lower = ?`,
        )
        .all(
          addressed.project.toLowerCase(),
          addressed.agent_kind,
          addressed.alias.toLowerCase(),
        ) as Record<string, unknown>[];
    } else {
      // 旧格式 "<项目>/<别名>"：同样只认精确匹配
      const slashIdx = stripped.indexOf("/");
      if (slashIdx <= 0) return null;
      const proj = stripped.slice(0, slashIdx).trim().toLowerCase();
      const alias = stripped.slice(slashIdx + 1).trim().toLowerCase();
      if (!proj || !alias) return null;
      rows = this.db
        .prepare(`SELECT * FROM peers WHERE project_lower = ? AND alias_lower = ?`)
        .all(proj, alias) as Record<string, unknown>[];
    }
    // 精确匹配到正好一个才算认出来
    return rows.length === 1 ? this.rowToPeer(rows[0]) : null;
  }

  /**
   * 找出项目里占用这个别名的 peer。闸门开着时只看同一 agent；关着时看整个项目。
   */
  private findAliasHolder(
    projectLower: string,
    agentKind: AgentKind,
    aliasLower: string,
    excludePeerId?: string,
  ): Record<string, unknown> | undefined {
    const rows = (
      this.isAgentScopedAliasesEnabled()
        ? this.db
            .prepare(
              `SELECT * FROM peers WHERE project_lower = ? AND agent_kind = ? AND alias_lower = ?`,
            )
            .all(projectLower, agentKind, aliasLower)
        : this.db
            .prepare(`SELECT * FROM peers WHERE project_lower = ? AND alias_lower = ?`)
            .all(projectLower, aliasLower)
    ) as Record<string, unknown>[];
    return rows.find((r) => String(r.peer_id) !== excludePeerId);
  }

  private allocateUniqueAliasInProject(
    projectName: string,
    agentKind: AgentKind,
    base: string,
    excludePeerId?: string,
  ): string {
    const cleanBase = sanitizeSegment(base);
    const projectLower = projectName.toLowerCase();
    let suffix = 1;

    while (true) {
      const candidate = `${cleanBase}-${suffix}`;
      if (!this.findAliasHolder(projectLower, agentKind, candidate.toLowerCase(), excludePeerId)) {
        return candidate;
      }
      suffix += 1;
    }
  }

  /**
   * 为需要让出别名的非活跃 peer 分配 `<stem>-archive` / `<stem>-archive-<N>`。
   * 自动遵循 `agent_scoped_aliases` 闸门（经由 `findAliasHolder`），
   * 并避开 `forbiddenAliasLower`（例如调用方显式请求的别名）与 `reservedLower`（批量预览已预占集合）。
   */
  private allocateArchiveAliasInProject(
    projectName: string,
    agentKind: AgentKind,
    currentAlias: string,
    excludePeerId?: string,
    forbiddenAliasLower?: string,
    reservedLower?: Set<string>,
  ): string {
    const stem = sanitizeSegment(stripArchiveSuffix(currentAlias));
    const projectLower = projectName.toLowerCase();
    const isFree = (candidate: string): boolean => {
      const candidateLower = candidate.toLowerCase();
      if (forbiddenAliasLower && candidateLower === forbiddenAliasLower) return false;
      if (reservedLower?.has(candidateLower)) return false;
      return !this.findAliasHolder(projectLower, agentKind, candidateLower, excludePeerId);
    };

    const first = sanitizeSegment(`${stem}-archive`);
    if (isFree(first)) return first;

    let suffix = 2;
    while (true) {
      const candidate = sanitizeSegment(`${stem}-archive-${suffix}`);
      if (isFree(candidate)) return candidate;
      suffix += 1;
    }
  }

  /**
   * 抽取 `upsertPeerUnlocked` 中解析 `(workspacePath, cwd, projectName, requestedAlias)` 的纯逻辑，
   * 供 `upsertPeerUnlocked` 与只读冲突查询 `findAliasConflictForInput` 共用。
   */
  private resolveProjectAndRequestedAlias(
    input: UpsertPeerInput,
    existing: Peer | null,
  ): {
    workspacePath: string | null;
    cwd: string | null;
    projectName: string;
    requestedAlias: string | undefined;
  } {
    const workspacePath =
      input.workspace_path !== undefined
        ? input.workspace_path
        : (existing?.workspace_path ?? null);
    const cwd = input.cwd !== undefined ? input.cwd : (existing?.cwd ?? null);

    // Determine project_name: explicit input > derived from new workspace/cwd > existing project_name > derived
    let projectName: string;
    if (input.project_name !== undefined && input.project_name.trim().length > 0) {
      projectName = deriveProjectName(workspacePath, cwd, input.project_name);
    } else if (existing && existing.project_name && existing.project_name !== "global") {
      projectName = existing.project_name;
    } else {
      projectName = deriveProjectName(workspacePath, cwd, null);
    }

    // If user passed "Project/alias" (or "agent:Project/alias") into alias, split cleanly!
    let requestedAlias = input.alias?.trim();
    const addressed =
      requestedAlias && !input.alias_literal ? parseAgentAddress(requestedAlias) : null;
    if (addressed) {
      if (addressed.agent_kind !== input.agent_kind) {
        throw new Error(
          `Alias "${requestedAlias}" names agent "${addressed.agent_kind}", but this peer is "${input.agent_kind}". Pass a plain alias or "${input.agent_kind}:<project>/<alias>".`,
        );
      }
      if (!input.project_name) {
        projectName = deriveProjectName(workspacePath, cwd, addressed.project);
      }
      requestedAlias = addressed.alias;
    } else if (requestedAlias && !input.alias_literal && requestedAlias.includes("/")) {
      const stripped = requestedAlias.replace(/^@+/, "");
      const slashIdx = stripped.indexOf("/");
      const maybeProject = stripped.slice(0, slashIdx).trim();
      const maybeAlias = stripped.slice(slashIdx + 1).trim();
      if (maybeProject && maybeAlias) {
        if (!input.project_name) {
          projectName = deriveProjectName(workspacePath, cwd, maybeProject);
        }
        requestedAlias = maybeAlias;
      }
    }

    return { workspacePath, cwd, projectName, requestedAlias };
  }

  /**
   * 只读查询：如果这次 `upsertPeer(input)` 显式请求的别名在目标项目内已有其他占用方，返回该占用方 peer；
   * 若输入含非法/不匹配地址、无显式 `alias` 或无冲突，返回 `null`。
   */
  findAliasConflictForInput(input: UpsertPeerInput): Peer | null {
    if (!isAgentKind(input.agent_kind)) return null;
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(input.native_id) || input.native_id.includes("/")) {
      return null;
    }
    if (!input.alias?.trim()) return null;

    const peerId = canonicalPeerId(input.agent_kind, input.native_id);
    const existing = this.getPeerById(peerId);
    let resolved: ReturnType<NuntiaStore["resolveProjectAndRequestedAlias"]>;
    try {
      resolved = this.resolveProjectAndRequestedAlias(input, existing);
    } catch {
      return null;
    }
    if (!resolved.requestedAlias || resolved.requestedAlias.length === 0) return null;
    const cleanRequested = sanitizeSegment(resolved.requestedAlias);
    const conflict = this.findAliasHolder(
      resolved.projectName.toLowerCase(),
      input.agent_kind,
      cleanRequested.toLowerCase(),
      peerId,
    );
    return conflict ? this.rowToPeer(conflict) : null;
  }

  /**
   * 登记或更新 peer。选别名（findAliasHolder / 自动编号）和写入放在同一个 BEGIN IMMEDIATE 里：
   * 多个进程并发自动编号时，后来的会等前一个提交后再读，不会选到同一个别名后撞上 UNIQUE。
   * 已经在事务里（调用方自己开了事务）就直接执行。
   */
  upsertPeer(input: UpsertPeerInput): Peer {
    if (this.db.isTransaction) return this.upsertPeerUnlocked(input);
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const peer = this.upsertPeerUnlocked(input);
      this.db.exec("COMMIT;");
      return peer;
    } catch (err) {
      if (this.db.isTransaction) {
        try {
          this.db.exec("ROLLBACK;");
        } catch {
          // 已自动回滚时保留原始错误
        }
      }
      throw err;
    }
  }

  private upsertPeerUnlocked(input: UpsertPeerInput): Peer {
    if (!isAgentKind(input.agent_kind)) {
      throw new Error(
        `Invalid agent_kind "${String(input.agent_kind)}". Must be one of: ${AGENT_KINDS.join(", ")}.`,
      );
    }
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(input.native_id)) {
      throw new Error("Conversation/session IDs must not contain control characters (newlines, tabs, ...).");
    }
    if (input.native_id.includes("/")) {
      throw new Error(
        `"${input.native_id}" is not a conversation/session ID (IDs never contain "/"). If this is an address like "@<agent>:<project>/<alias>", pass your own session_id / peer_id instead.`,
      );
    }
    const peerId = canonicalPeerId(input.agent_kind, input.native_id);
    const existing = this.getPeerById(peerId);
    const now = nowIso();
    // 报来的时间不能晚于现在（时钟偏差时文件时间可能在未来，不然会一直排在最前面）
    const reportedSeen =
      input.last_seen_at && !Number.isNaN(Date.parse(input.last_seen_at))
        ? new Date(Math.min(Date.parse(input.last_seen_at), Date.now())).toISOString()
        : null;
    const seenAt = !reportedSeen
      ? now
      : existing && existing.last_seen_at > reportedSeen
        ? existing.last_seen_at
        : reportedSeen;

    const { workspacePath, cwd, projectName, requestedAlias } =
      this.resolveProjectAndRequestedAlias(input, existing);
    const projectLower = projectName.toLowerCase();

    let resolvedAlias: string;
    if (requestedAlias && requestedAlias.length > 0) {
      const cleanRequested = sanitizeSegment(requestedAlias);
      const conflict = this.findAliasHolder(
        projectLower,
        input.agent_kind,
        cleanRequested.toLowerCase(),
        peerId,
      );
      if (conflict) {
        if (isInactivePeerStatus(conflict.status)) {
          const conflictPeerId = String(conflict.peer_id);
          const releasedAlias = this.allocateArchiveAliasInProject(
            String(conflict.project_name),
            String(conflict.agent_kind) as AgentKind,
            String(conflict.alias),
            conflictPeerId,
            cleanRequested.toLowerCase(),
          );
          this.db
            .prepare(`UPDATE peers SET alias = ?, alias_lower = ? WHERE peer_id = ?`)
            .run(releasedAlias, releasedAlias.toLowerCase(), conflictPeerId);
        } else {
          throw new Error(
            `Alias "@${formatQualifiedAlias(projectName, cleanRequested, input.agent_kind)}" is already taken in project "${projectName}" by ${String(conflict.agent_kind)} peer "${String(conflict.peer_id)}". Choose another alias.`,
          );
        }
      }
      resolvedAlias = cleanRequested;
    } else if (existing) {
      // Ensure existing alias doesn't collide if project_name just moved from "global" -> real project
      const conflict = this.findAliasHolder(
        projectLower,
        input.agent_kind,
        existing.alias.toLowerCase(),
        peerId,
      );
      if (conflict) {
        resolvedAlias = this.allocateUniqueAliasInProject(
          projectName,
          input.agent_kind,
          existing.alias,
          peerId,
        );
      } else {
        resolvedAlias = existing.alias;
      }
    } else {
      resolvedAlias = this.allocateUniqueAliasInProject(
        projectName,
        input.agent_kind,
        defaultAliasBase(input.agent_kind),
        peerId,
      );
    }

    const mergedTags = input.tags !== undefined ? input.tags : (existing?.tags ?? []);
    const mergedMeta = {
      ...(existing?.metadata ?? {}),
      ...(input.metadata ?? {}),
    };
    const role = input.role !== undefined ? input.role : (existing?.role ?? null);
    const summary = input.summary !== undefined ? input.summary : (existing?.summary ?? null);
    const model = input.model !== undefined ? input.model : (existing?.model ?? null);
    const lastUserInput =
      input.last_user_input !== undefined
        ? input.last_user_input
          ? input.last_user_input.slice(0, 300)
          : null
        : (existing?.last_user_input ?? null);

    // Pin first user input as stable topic unless explicitly updated via input.topic
    let topic: string | null;
    if (input.topic !== undefined && input.topic.trim().length > 0) {
      topic = deriveTopicFromInput(input.topic);
    } else if (existing?.topic && existing.topic.trim().length > 0) {
      topic = existing.topic;
    } else {
      topic = deriveTopicFromInput(lastUserInput);
    }

    const status: PeerStatus = input.status ?? existing?.status ?? "active";

    if (existing) {
      this.db
        .prepare(
          `UPDATE peers SET
            project_name = ?,
            project_lower = ?,
            alias = ?,
            alias_lower = ?,
            topic = ?,
            role = ?,
            summary = ?,
            tags_json = ?,
            workspace_path = ?,
            cwd = ?,
            model = ?,
            last_user_input = ?,
            status = ?,
            last_seen_at = ?,
            metadata_json = ?
          WHERE peer_id = ?`,
        )
        .run(
          projectName,
          projectLower,
          resolvedAlias,
          resolvedAlias.toLowerCase(),
          topic,
          role,
          summary,
          JSON.stringify(mergedTags),
          workspacePath,
          cwd,
          model,
          lastUserInput,
          status,
          seenAt,
          JSON.stringify(mergedMeta),
          peerId,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO peers (
            peer_id, agent_kind, native_id, project_name, project_lower,
            alias, alias_lower, topic, role, summary,
            tags_json, workspace_path, cwd, model, last_user_input, status,
            created_at, last_seen_at, metadata_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          peerId,
          input.agent_kind,
          input.native_id,
          projectName,
          projectLower,
          resolvedAlias,
          resolvedAlias.toLowerCase(),
          topic,
          role,
          summary,
          JSON.stringify(mergedTags),
          workspacePath,
          cwd,
          model,
          lastUserInput,
          status,
          now,
          seenAt,
          JSON.stringify(mergedMeta),
        );
    }

    return this.getPeerById(peerId)!;
  }

  /**
   * peer 清理候选：last_seen_at 早于 before 的 peer（可按 agent 过滤）。
   * 不看 status：新登记的 peer 默认就是 active，很久不活动的会话 status 也不会自己变，只按时间判断。
   * pending 是发给它、还没投出去（queued / delivering）的消息条数，删掉 peer 时这些消息会被标成 failed。
   */
  listPruneCandidates(params: {
    before?: string;
    agentKind?: AgentKind;
    /** 只要这些状态的 peer（比如 archived、gone）；和 before 同时给时两个条件都要满足 */
    statuses?: PeerStatus[];
  }): Array<{ peer: Peer; pending: number }> {
    const clauses: string[] = [];
    const args: string[] = [];
    if (params.before) {
      clauses.push(`last_seen_at < ?`);
      args.push(params.before);
    }
    if (params.statuses && params.statuses.length > 0) {
      clauses.push(`status IN (${params.statuses.map(() => "?").join(", ")})`);
      args.push(...params.statuses);
    }
    if (clauses.length === 0) throw new Error("listPruneCandidates: need before or statuses");
    if (params.agentKind) {
      clauses.push(`agent_kind = ?`);
      args.push(params.agentKind);
    }
    const rows = this.db
      .prepare(`SELECT * FROM peers WHERE ${clauses.join(" AND ")} ORDER BY last_seen_at ASC`)
      .all(...args) as Record<string, unknown>[];
    return rows.map((r) => {
      const peer = this.rowToPeer(r);
      return { peer, pending: this.countPendingFor(peer.peer_id) };
    });
  }

  /** 只改 status，不动 last_seen_at（归档同步用：同步不代表会话在活动）。返回是否真的改了。 */
  setPeerStatus(peerId: string, status: PeerStatus): boolean {
    return Number(this.db.prepare(`UPDATE peers SET status = ? WHERE peer_id = ? AND status <> ?`).run(status, peerId, status).changes) > 0;
  }

  /** 给一条仍是 queued 的消息写上 last_error（不改状态），用于“目标不活跃、没推送”的标记。 */
  markQueuedSkipped(msgId: string, reason: string): void {
    this.db.prepare(`UPDATE messages SET last_error = ? WHERE msg_id = ? AND status = 'queued'`).run(reason, msgId);
  }

  /** 给发给这个 peer、还在排队、还没有标记的消息都写上 last_error（目标不活跃时补标记）。 */
  markQueuedSkippedFor(peerId: string, reason: string): number {
    return Number(
      this.db
        .prepare(`UPDATE messages SET last_error = ? WHERE to_peer_id = ? AND status = 'queued' AND last_error IS NULL`)
        .run(reason, peerId).changes,
    );
  }

  /** 对话恢复后，清掉发给它、还在排队的消息上的某个跳过标记，让 flush 重新推送。返回清掉的条数。 */
  clearSkipMarks(peerId: string, prefix: string): number {
    return Number(
      this.db
        .prepare(`UPDATE messages SET last_error = NULL WHERE to_peer_id = ? AND status = 'queued' AND last_error LIKE ?`)
        .run(peerId, `${prefix}%`).changes,
    );
  }

  /** 发给这个 peer、还没投出去（queued / delivering）的消息条数。 */
  countPendingFor(peerId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM messages WHERE to_peer_id = ? AND status IN ('queued', 'delivering')`)
      .get(peerId) as { n: number };
    return Number(row.n);
  }

  /**
   * 删除 peer。发给它、还没投出去的消息改成 failed（注明收件人已移除），历史消息、线程、项目登记都保留。
   * 在一个事务里做完。返回删掉的 peer 数和改成 failed 的消息数。
   */
  removePeers(
    peerIds: string[],
    reason = "recipient peer was removed",
    options?: { seenBefore?: string },
  ): { removed: number; failed_messages: number; removed_ids: string[] } {
    if (peerIds.length === 0) return { removed: 0, failed_messages: 0, removed_ids: [] };
    const failMsgs = this.db.prepare(
      `UPDATE messages SET status = 'failed', claimed_at = NULL, last_error = ?
       WHERE to_peer_id = ? AND status IN ('queued', 'delivering')`,
    );
    const pendingIds = this.db.prepare(
      `SELECT msg_id FROM messages WHERE to_peer_id = ? AND status IN ('queued', 'delivering')`,
    );
    const delPeer = this.db.prepare(`DELETE FROM peers WHERE peer_id = ?`);
    // seenBefore：只删 last_seen_at 仍早于它的（预览之后被刷新成活跃的不删）
    const stillStale = this.db.prepare(`SELECT 1 FROM peers WHERE peer_id = ? AND last_seen_at < ?`);
    let removed = 0;
    let failed = 0;
    const removedIds: string[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const id of peerIds) {
        if (options?.seenBefore && !stillStale.get(id, options.seenBefore)) continue;
        const ids = (pendingIds.all(id) as Array<{ msg_id: string }>).map((r) => r.msg_id);
        failed += Number(failMsgs.run(reason, id).changes);
        for (const msgId of ids) this.appendDeliveryLog(msgId, "nuntia:peers-remove", "failed", reason);
        const n = Number(delPeer.run(id).changes);
        removed += n;
        if (n > 0) removedIds.push(id);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return { removed, failed_messages: failed, removed_ids: removedIds };
  }

  /**
   * 预览需要释放别名的非活跃（archived / gone）peer。只读，不修改数据库。
   * 默认跳过已带 `-archive` 后缀的别名和默认自动别名（`agy-N` / `claude-N` / `codex-N`）。
   */
  listAliasReleaseCandidates(opts?: {
    statuses?: Array<"archived" | "gone">;
    agentKind?: AgentKind;
    includeAuto?: boolean;
  }): AliasReleaseCandidate[] {
    const statuses: Array<"archived" | "gone"> =
      opts?.statuses && opts.statuses.length > 0 ? opts.statuses : ["archived", "gone"];
    const clauses: string[] = [`status IN (${statuses.map(() => "?").join(", ")})`];
    const args: string[] = [...statuses];
    if (opts?.agentKind) {
      clauses.push(`agent_kind = ?`);
      args.push(opts.agentKind);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM peers WHERE ${clauses.join(" AND ")} ORDER BY project_lower ASC, agent_kind ASC, alias_lower ASC, peer_id ASC`,
      )
      .all(...args) as Record<string, unknown>[];

    const agentScoped = this.isAgentScopedAliasesEnabled();
    const reservedByScope = new Map<string, Set<string>>();
    const candidates: AliasReleaseCandidate[] = [];

    for (const row of rows) {
      const peer = this.rowToPeer(row);
      if (isArchiveSuffixedAlias(peer.alias)) continue;
      if (!opts?.includeAuto && isDefaultAutoAlias(peer.alias, peer.agent_kind)) continue;

      const scopeKey = agentScoped
        ? `${peer.project_name.toLowerCase()}\0${peer.agent_kind}`
        : peer.project_name.toLowerCase();
      let reserved = reservedByScope.get(scopeKey);
      if (!reserved) {
        reserved = new Set<string>();
        reservedByScope.set(scopeKey, reserved);
      }

      const toAlias = this.allocateArchiveAliasInProject(
        peer.project_name,
        peer.agent_kind,
        peer.alias,
        peer.peer_id,
        undefined,
        reserved,
      );
      reserved.add(toAlias.toLowerCase());

      candidates.push({
        peer,
        from_alias: peer.alias,
        from_qualified_alias: peer.qualified_alias,
        to_alias: toAlias,
        to_qualified_alias: formatQualifiedAlias(peer.project_name, toAlias, peer.agent_kind),
      });
    }

    return candidates;
  }

  /**
   * 批量释放非活跃 peer 的别名（改名为 `<stem>-archive` / `<stem>-archive-<N>`）。
   * 仅更新 `alias` 和 `alias_lower`，绝不修改 `peer_id`、`status`、`last_seen_at` 或历史消息/线程。
   * 在单个 `BEGIN IMMEDIATE` 事务内逐条重查，跳过已不存在、已恢复活跃、已带归档后缀或不符合过滤条件的条目。
   */
  releaseInactiveAliases(
    peerIds: string[],
    opts?: { statuses?: Array<"archived" | "gone">; includeAuto?: boolean },
  ): { released: number; peers: ReleasedPeerAlias[]; skipped: string[] } {
    if (peerIds.length === 0) return { released: 0, peers: [], skipped: [] };
    const allowedStatuses = new Set<string>(
      opts?.statuses && opts.statuses.length > 0 ? opts.statuses : ["archived", "gone"],
    );
    const updateAlias = this.db.prepare(
      `UPDATE peers SET alias = ?, alias_lower = ? WHERE peer_id = ?`,
    );
    const releasedPeers: ReleasedPeerAlias[] = [];
    const skipped: string[] = [];

    const runBody = (): void => {
      for (const id of peerIds) {
        const peer = this.getPeerById(id);
        if (!peer) {
          skipped.push(id);
          continue;
        }
        if (!isInactivePeerStatus(peer.status) || !allowedStatuses.has(peer.status)) {
          skipped.push(id);
          continue;
        }
        if (isArchiveSuffixedAlias(peer.alias)) {
          skipped.push(id);
          continue;
        }
        if (!opts?.includeAuto && isDefaultAutoAlias(peer.alias, peer.agent_kind)) {
          skipped.push(id);
          continue;
        }
        const toAlias = this.allocateArchiveAliasInProject(
          peer.project_name,
          peer.agent_kind,
          peer.alias,
          peer.peer_id,
        );
        updateAlias.run(toAlias, toAlias.toLowerCase(), peer.peer_id);
        releasedPeers.push({
          peer_id: peer.peer_id,
          agent_kind: peer.agent_kind,
          project_name: peer.project_name,
          status: peer.status,
          from_alias: peer.alias,
          from_qualified_alias: peer.qualified_alias,
          to_alias: toAlias,
          to_qualified_alias: formatQualifiedAlias(peer.project_name, toAlias, peer.agent_kind),
        });
      }
    };

    if (this.db.isTransaction) {
      runBody();
    } else {
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        runBody();
        this.db.exec("COMMIT;");
      } catch (err) {
        if (this.db.isTransaction) {
          try {
            this.db.exec("ROLLBACK;");
          } catch {
            // 已自动回滚
          }
        }
        throw err;
      }
    }

    return {
      released: releasedPeers.length,
      peers: releasedPeers,
      skipped,
    };
  }

  /** 把整个库备份成一个独立文件（VACUUM INTO，WAL 模式下也是一致的快照）。 */
  backupTo(filePath: string): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.db.exec(`VACUUM INTO '${filePath.replace(/'/g, "''")}'`);
  }

  getPeerById(peerId: string): Peer | null {
    const row = this.db
      .prepare(`SELECT * FROM peers WHERE peer_id = ?`)
      .get(peerId) as Record<string, unknown> | undefined;
    return row ? this.rowToPeer(row) : null;
  }

  getPeerByNativeId(nativeId: string, preferredKind?: AgentKind): Peer | null {
    const trimmed = nativeId.trim();
    if (!trimmed) return null;
    if (preferredKind) {
      const exact = this.getPeerById(canonicalPeerId(preferredKind, trimmed));
      if (exact) return exact;
    }
    const rows = this.db
      .prepare(`SELECT * FROM peers WHERE native_id = ? ORDER BY last_seen_at DESC`)
      .all(trimmed) as Record<string, unknown>[];
    if (rows.length === 1) return this.rowToPeer(rows[0]);
    return null;
  }

  private formatCandidateList(rows: Record<string, unknown>[]): string {
    return rows
      .map((r) => {
        const p = this.rowToPeer(r);
        // 只显示显式设置的 topic：推断出来的 topic 取自会话的用户输入，不能经报错带给别的调用方（M5）。
        const topic = p.metadata?.topicSource === "explicit" ? p.topic : null;
        const topicPart = topic ? ` topic="${topic.slice(0, 40)}"` : "";
        return `@${p.qualified_alias} (${p.peer_id}${topicPart})`;
      })
      .join(", ");
  }

  resolvePeer(query: string): Peer | null {
    const raw = query.trim();
    if (!raw) return null;
    const stripped = raw.replace(/^@+/, "");

    // 正好一个候选就投给它，多于一个就报错并列出候选，不乱投。
    const pickUnique = (
      rows: Record<string, unknown>[],
      ambiguityMessage: (candidates: string) => string,
    ): Peer | null => {
      if (rows.length === 0) return null;
      if (rows.length === 1) return this.rowToPeer(rows[0]);
      throw new Error(ambiguityMessage(this.formatCandidateList(rows)));
    };

    // 1. Agent-qualified address (e.g. "claude:my-app/reviewer", "@agy:backend/lead").
    //    放在 peer_id 之前：新地址和 peer_id 都是 "<agent>:..." 的形状，但 peer_id 永远不含 "/"。
    const addressed = parseAgentAddress(stripped);
    if (addressed) {
      const proj = addressed.project.toLowerCase();
      const alias = addressed.alias.toLowerCase();
      const exact = this.db
        .prepare(
          `SELECT * FROM peers WHERE project_lower = ? AND agent_kind = ? AND alias_lower = ?`,
        )
        .all(proj, addressed.agent_kind, alias) as Record<string, unknown>[];
      const exactPeer = pickUnique(
        exact,
        (c) => `Ambiguous target "${query}": ${c}. Use the full peer_id.`,
      );
      if (exactPeer) return exactPeer;

      // Unique prefix match within that project and agent (exclude archived/gone peers)
      if (alias.length >= 2) {
        const prefixRows = this.db
          .prepare(
            `SELECT * FROM peers WHERE project_lower = ? AND agent_kind = ? AND alias_lower LIKE ? ESCAPE '\\' AND status NOT IN ('archived', 'gone') ORDER BY last_seen_at DESC`,
          )
          .all(proj, addressed.agent_kind, `${escapeLike(alias)}%`) as Record<string, unknown>[];
        const prefixPeer = pickUnique(
          prefixRows,
          (c) =>
            `Ambiguous target "${query}" among ${addressed.agent_kind} peers in project "${addressed.project}": ${c}.`,
        );
        if (prefixPeer) return prefixPeer;
      }
      return null;
    }

    // 2. Exact canonical peer_id
    const byId = this.getPeerById(stripped);
    if (byId) return byId;

    // 3. Legacy scoped project/alias without agent (e.g. "my-app/reviewer" or "@backend/agy-1").
    //    Different agents may share an alias in one project; if so, refuse and list candidates.
    if (stripped.includes("/")) {
      const slashIdx = stripped.indexOf("/");
      const proj = stripped.slice(0, slashIdx).trim().toLowerCase();
      const alias = stripped.slice(slashIdx + 1).trim().toLowerCase();
      if (proj && alias) {
        const exactScoped = this.db
          .prepare(
            `SELECT * FROM peers WHERE project_lower = ? AND alias_lower = ? ORDER BY last_seen_at DESC`,
          )
          .all(proj, alias) as Record<string, unknown>[];
        const exactPeer = pickUnique(
          exactScoped,
          (c) =>
            `Ambiguous target "${query}": several agents in project "${proj}" use this alias: ${c}. Use "@<agent>:<project>/<alias>" or the full peer_id.`,
        );
        if (exactPeer) return exactPeer;

        // Unique prefix match within that project (exclude archived/gone peers)
        if (alias.length >= 2) {
          const scopedPrefix = this.db
            .prepare(
              `SELECT * FROM peers WHERE project_lower = ? AND alias_lower LIKE ? ESCAPE '\\' AND status NOT IN ('archived', 'gone') ORDER BY last_seen_at DESC`,
            )
            .all(proj, `${escapeLike(alias)}%`) as Record<string, unknown>[];
          const prefixPeer = pickUnique(
            scopedPrefix,
            (c) => `Ambiguous target "${query}" in project "${proj}": ${c}.`,
          );
          if (prefixPeer) return prefixPeer;
        }
        return null;
      }
    }

    // 4. Exact unscoped alias across projects and agents
    const byAliasAll = this.db
      .prepare(
        `SELECT * FROM peers WHERE alias_lower = ? ORDER BY last_seen_at DESC`,
      )
      .all(stripped.toLowerCase()) as Record<string, unknown>[];
    const aliasPeer = pickUnique(
      byAliasAll,
      (c) =>
        `Ambiguous alias "@${stripped}" matches several peers: ${c}. Use "@<agent>:<project>/${stripped}" or the full peer_id to address accurately.`,
    );
    if (aliasPeer) return aliasPeer;

    // 5. Exact native_id
    const byNative = this.db
      .prepare(
        `SELECT * FROM peers WHERE native_id = ? ORDER BY last_seen_at DESC`,
      )
      .all(stripped) as Record<string, unknown>[];
    if (byNative.length === 1) return this.rowToPeer(byNative[0]);
    if (byNative.length > 1) {
      throw new Error(
        `Ambiguous native_id "${stripped}" matches multiple peers: ${this.formatCandidateList(byNative)}`,
      );
    }

    // 6. Unique prefix match on native_id or active alias (minimum 4 chars)
    if (stripped.length >= 4) {
      const prefixAll = this.db
        .prepare(
          `SELECT * FROM peers WHERE native_id LIKE ? ESCAPE '\\' OR (alias_lower LIKE ? ESCAPE '\\' AND status NOT IN ('archived', 'gone')) ORDER BY last_seen_at DESC`,
        )
        .all(`${escapeLike(stripped)}%`, `${escapeLike(stripped.toLowerCase())}%`) as Record<string, unknown>[];
      if (prefixAll.length === 1) return this.rowToPeer(prefixAll[0]);
      if (prefixAll.length > 1) {
        throw new Error(
          `Ambiguous target "${query}" matches multiple peers: ${this.formatCandidateList(prefixAll)}. Specify "@<agent>:<project>/<alias>" or the full peer_id.`,
        );
      }
    }

    return null;
  }

  listPeers(filter?: {
    agent_kind?: AgentKind;
    project?: string;
    /** 项目名精确匹配（不分大小写），和 project 的子串匹配不同 */
    project_exact?: string;
    workspace_contains?: string;
    query?: string;
    limit?: number;
    /** 不设条数上限（给广播用：先截断再过滤会漏人，过滤要在完整结果上做） */
    unlimited?: boolean;
    /** query 只搜项目、别名、role、summary、peer_id，不搜可能含用户输入的 topic、last_user_input */
    public_fields_only?: boolean;
    /** 不列这些状态的 peer（list_peers 默认不列 archived、gone） */
    exclude_statuses?: PeerStatus[];
  }): Peer[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.exclude_statuses && filter.exclude_statuses.length > 0) {
      clauses.push(`status NOT IN (${filter.exclude_statuses.map(() => "?").join(", ")})`);
      params.push(...filter.exclude_statuses);
    }

    if (filter?.agent_kind) {
      clauses.push(`agent_kind = ?`);
      params.push(filter.agent_kind);
    }
    if (filter?.project) {
      // 过滤值按字面匹配：%、_ 和反斜杠都转义，配合 ESCAPE '\\'
      clauses.push(`project_lower LIKE ? ESCAPE '\\'`);
      params.push(`%${escapeLike(filter.project.toLowerCase())}%`);
    }
    if (filter?.project_exact) {
      clauses.push(`project_lower = ?`);
      params.push(filter.project_exact.toLowerCase());
    }
    if (filter?.workspace_contains) {
      clauses.push(
        `(LOWER(COALESCE(workspace_path, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(cwd, '')) LIKE ? ESCAPE '\\')`,
      );
      const q = `%${escapeLike(filter.workspace_contains.toLowerCase())}%`;
      params.push(q, q);
    }
    if (filter?.query) {
      const q = `%${escapeLike(filter.query.toLowerCase())}%`;
      if (filter.public_fields_only) {
        // MCP 调用方：topic 和 last_user_input 可能来自别的会话的用户输入，不参与搜索，
        // 否则能靠“搜得到/搜不到”逐字猜出别人输入的内容（M5）
        clauses.push(
          `(project_lower LIKE ? ESCAPE '\\' OR alias_lower LIKE ? ESCAPE '\\' OR LOWER(COALESCE(role, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(summary, '')) LIKE ? ESCAPE '\\' OR LOWER(peer_id) LIKE ? ESCAPE '\\')`,
        );
        params.push(q, q, q, q, q);
      } else {
        clauses.push(
          `(project_lower LIKE ? ESCAPE '\\' OR alias_lower LIKE ? ESCAPE '\\' OR LOWER(COALESCE(topic, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(role, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(summary, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(last_user_input, '')) LIKE ? ESCAPE '\\' OR LOWER(peer_id) LIKE ? ESCAPE '\\')`,
        );
        params.push(q, q, q, q, q, q, q);
      }
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitSql = filter?.unlimited ? "" : " LIMIT ?";
    if (!filter?.unlimited) {
      params.push(Math.max(1, Math.min(filter?.limit ?? 50, 200)));
    }

    const rows = this.db
      .prepare(`SELECT * FROM peers ${where} ORDER BY last_seen_at DESC${limitSql}`)
      .all(...params) as Record<string, unknown>[];

    return rows.map((r) => this.rowToPeer(r));
  }

  ensureThread(params: {
    thread_id?: string;
    subject: string;
    created_by: string;
  }): Thread {
    const now = nowIso();
    const callerThreadId = params.thread_id?.trim();
    // 调用方传入的 thread_id 要按 id 规则校验；系统生成的 thr_... 本来就合法
    if (callerThreadId) assertSafeId(callerThreadId, { forCmd: true, label: "thread_id" });
    const threadId = callerThreadId || generateId("thr");
    const existing = this.db
      .prepare(`SELECT * FROM threads WHERE thread_id = ?`)
      .get(threadId) as Record<string, unknown> | undefined;

    if (existing) {
      this.db
        .prepare(`UPDATE threads SET updated_at = ? WHERE thread_id = ?`)
        .run(now, threadId);
    } else {
      this.db
        .prepare(
          `INSERT INTO threads (thread_id, subject, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(threadId, params.subject, params.created_by, now, now);
    }

    return this.getThreadMeta(threadId)!;
  }

  getThreadMeta(threadId: string): Thread | null {
    const row = this.db
      .prepare(
        `SELECT t.*, (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.thread_id) AS message_count
         FROM threads t WHERE t.thread_id = ?`,
      )
      .get(threadId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      thread_id: String(row.thread_id),
      subject: String(row.subject),
      created_by: String(row.created_by),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
      message_count: Number(row.message_count ?? 0),
    };
  }

  createMessage(params: {
    thread_id?: string;
    reply_to_msg_id?: string | null;
    from_peer_id: string;
    to_peer_id: string;
    delivery_mode: DeliveryMode;
    subject: string;
    body_verbatim: string;
    attachments: Attachment[];
    requires_reply: boolean;
    expects_ack: boolean;
    hop_count: number;
    loop_guard_triggered: boolean;
  }): Message {
    const msgId = generateId("msg");
    const now = nowIso();
    const thread = this.ensureThread({
      thread_id: params.thread_id,
      subject: params.subject,
      created_by: params.from_peer_id,
    });

    const bodySha256 = sha256Text(params.body_verbatim);
    const msgBlobDir = path.join(this.blobsDir, msgId);
    fs.mkdirSync(msgBlobDir, { recursive: true });
    const bodyBlobPath = path.join(msgBlobDir, "body.txt");
    fs.writeFileSync(bodyBlobPath, params.body_verbatim, "utf8");

    const metadataPayload = {
      msg_id: msgId,
      thread_id: thread.thread_id,
      reply_to_msg_id: params.reply_to_msg_id ?? null,
      from_peer_id: params.from_peer_id,
      to_peer_id: params.to_peer_id,
      delivery_mode: params.delivery_mode,
      subject: params.subject,
      body_sha256: bodySha256,
      attachments: params.attachments,
      requires_reply: params.requires_reply,
      expects_ack: params.expects_ack,
      hop_count: params.hop_count,
      loop_guard_triggered: params.loop_guard_triggered,
      created_at: now,
    };
    fs.writeFileSync(
      path.join(msgBlobDir, "envelope.json"),
      JSON.stringify(metadataPayload, null, 2),
      "utf8",
    );

    this.db
      .prepare(
        `INSERT INTO messages (
          msg_id, thread_id, reply_to_msg_id, from_peer_id, to_peer_id,
          delivery_mode, subject, body_verbatim, body_sha256, blob_path,
          attachments_json, requires_reply, expects_ack, status,
          delivery_attempts, hop_count, loop_guard_triggered, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?)`,
      )
      .run(
        msgId,
        thread.thread_id,
        params.reply_to_msg_id ?? null,
        params.from_peer_id,
        params.to_peer_id,
        params.delivery_mode,
        params.subject,
        params.body_verbatim,
        bodySha256,
        bodyBlobPath,
        JSON.stringify(params.attachments),
        params.requires_reply ? 1 : 0,
        params.expects_ack ? 1 : 0,
        params.hop_count,
        params.loop_guard_triggered ? 1 : 0,
        now,
      );

    return this.getMessageById(msgId)!;
  }

  getMessageById(msgId: string): Message | null {
    const row = this.db
      .prepare(`SELECT * FROM messages WHERE msg_id = ?`)
      .get(msgId) as Record<string, unknown> | undefined;
    return row ? this.rowToMessage(row) : null;
  }

  getThreadMessages(threadId: string): Message[] {
    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC`)
      .all(threadId) as Record<string, unknown>[];
    return rows.map((r) => this.rowToMessage(r));
  }

  getInbox(
    peerId: string,
    options?: {
      unread_only?: boolean;
      limit?: number;
      delivery_modes?: DeliveryMode[];
      statuses?: MessageStatus[];
    },
  ): Message[] {
    const clauses: string[] = [`to_peer_id = ?`];
    const params: (string | number)[] = [peerId];

    if (options?.statuses && options.statuses.length > 0) {
      clauses.push(
        `status IN (${options.statuses.map(() => "?").join(", ")})`,
      );
      params.push(...options.statuses);
    } else if (options?.unread_only) {
      clauses.push(`status IN ('queued', 'delivering', 'delivered')`);
    }

    if (options?.delivery_modes && options.delivery_modes.length > 0) {
      clauses.push(
        `delivery_mode IN (${options.delivery_modes.map(() => "?").join(", ")})`,
      );
      params.push(...options.delivery_modes);
    }

    const limit = Math.max(1, Math.min(options?.limit ?? 30, 100));
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC LIMIT ?`,
      )
      .all(...params) as Record<string, unknown>[];

    return rows.map((r) => this.rowToMessage(r));
  }

  getPendingWakeMessages(
    agentKind?: AgentKind,
    limit = 20,
    options?: { excludeHeadlessDeferred?: boolean },
  ): Message[] {
    const clauses = [
      `m.status = 'queued'`,
      `m.delivery_mode IN ('wake', 'interrupt')`,
      // T3 Code 已移除：发给遗留 t3code peer 的消息永远推不出去，不要每次 flush 都重选、占掉名额
      `p.agent_kind <> 't3code'`,
    ];
    const params: (string | number)[] = [];
    // 工作目录不可用而没恢复的消息、发给已归档 / 已不存在的 agy 对话的消息：重试也不会成功，
    // 不管开关一律跳过，等 hook 取走（agy 对话恢复后，同步会清掉标记，再交给 flush）
    clauses.push(`(m.last_error IS NULL OR (m.last_error NOT LIKE ? AND m.last_error NOT LIKE ?))`);
    params.push(`${HEADLESS_SKIPPED_PREFIX}%`, `${TARGET_INACTIVE_PREFIX}%`);
    // 登记已同步成 archived / gone 的也跳过（不依赖调用方能不能读 agy 数据，比如 hook 里的 flush）
    clauses.push(`p.status NOT IN ('archived', 'gone')`);
    if (options?.excludeHeadlessDeferred) {
      // 没有恢复已退出会话而推迟的消息：等 hook 取走，不再推送（新旧两种前缀都认）
      clauses.push(`(m.last_error IS NULL OR (m.last_error NOT LIKE ? AND m.last_error NOT LIKE ?))`);
      params.push(`${HEADLESS_DEFERRED_PREFIX}%`, `${LEGACY_HEADLESS_DEFERRED_PREFIX}%`);
    }
    if (agentKind) {
      clauses.push(`p.agent_kind = ?`);
      params.push(agentKind);
    }
    params.push(Math.max(1, Math.min(limit, 100)));
    const rows = this.db
      .prepare(
        `SELECT m.* FROM messages m
         JOIN peers p ON p.peer_id = m.to_peer_id
         WHERE ${clauses.join(" AND ")}
         ORDER BY m.created_at ASC
         LIMIT ?`,
      )
      .all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.rowToMessage(r));
  }

  countUnread(peerId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM messages WHERE to_peer_id = ? AND status IN ('queued', 'delivering', 'delivered')`,
      )
      .get(peerId) as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  /**
   * 原子认领：只有 status 仍是 queued 才改成 delivering。
   * 认领成功返回认领令牌（写进 claimed_at 的时间戳），否则返回 null。
   * 多个进程同时认领同一条，只有一个会拿到令牌。之后 markMessageDelivered / markMessageFailed
   * 带上这个令牌，租期过期、消息被别人重新认领后，迟到的推送结果不会改到别人的认领上。
   */
  claimMessageForDelivery(msgId: string): string | null {
    const token = nowIso();
    const res = this.db
      .prepare(
        `UPDATE messages
         SET status = 'delivering', delivery_attempts = delivery_attempts + 1, claimed_at = ?
         WHERE msg_id = ? AND status = 'queued'`,
      )
      .run(token, msgId);
    return Number(res.changes) === 1 ? token : null;
  }

  /**
   * 把认领超过租期的 delivering 回收成 queued；没有 claimed_at 的旧数据（旧版代码认领的）先开始计租期，下一轮才回收。
   * 条件更新，不会碰刚被别人重新认领的消息。返回回收的条数。
   */
  reclaimStaleDelivering(leaseMs: number): number {
    // 旧版代码认领时不写 claimed_at：这类 delivering 可能正在被旧版进程推送，
    // 不能立刻回收（会重复投递），先补上当前时间，从现在起计租期
    this.db
      .prepare(`UPDATE messages SET claimed_at = ? WHERE status = 'delivering' AND claimed_at IS NULL`)
      .run(nowIso());
    const cutoff = new Date(Date.now() - leaseMs).toISOString();
    const rows = this.db
      .prepare(
        `SELECT msg_id FROM messages
         WHERE status = 'delivering' AND claimed_at < ?`,
      )
      .all(cutoff) as Array<{ msg_id: string }>;
    let n = 0;
    for (const row of rows) {
      const res = this.db
        .prepare(
          `UPDATE messages
           SET status = 'queued', claimed_at = NULL, last_error = 'delivery lease expired; reclaimed'
           WHERE msg_id = ? AND status = 'delivering' AND claimed_at < ?`,
        )
        .run(row.msg_id, cutoff);
      if (Number(res.changes) === 1) {
        n += 1;
        this.appendDeliveryLog(row.msg_id, "mailbox", "failed", "delivery lease expired; reclaimed to queued");
      }
    }
    return n;
  }

  /**
   * Hook 注入前的原子认领：queued 直接条件更新成 delivered。
   * 返回认领后的消息；已被别人拿走（changes 不为 1）时返回 null。
   */
  claimQueuedAsDelivered(msgId: string, channel: string, detail?: string): Message | null {
    const res = this.db
      .prepare(
        `UPDATE messages
         SET status = 'delivered',
             delivered_at = COALESCE(delivered_at, ?),
             last_error = NULL
         WHERE msg_id = ? AND status = 'queued'`,
      )
      .run(nowIso(), msgId);
    if (Number(res.changes) !== 1) return null;
    this.appendDeliveryLog(msgId, channel, "delivered", detail ?? null);
    return this.getMessageById(msgId);
  }

  /**
   * 标记已投递。只在 delivering（push 路径）或 queued（spawn 这类没有认领步骤的路径）时改；
   * acked / replied / 已 delivered 的消息状态不变。
   * 传了 claimToken（claimMessageForDelivery 的返回值）时，只有认领仍是这一次才改。
   */
  markMessageDelivered(
    msgId: string,
    channel: string,
    detail?: string,
    claimToken?: string,
  ): Message {
    const res = claimToken
      ? this.db
          .prepare(
            `UPDATE messages
             SET status = 'delivered',
                 delivered_at = COALESCE(delivered_at, ?),
                 last_error = NULL
             WHERE msg_id = ? AND status = 'delivering' AND claimed_at = ?`,
          )
          .run(nowIso(), msgId, claimToken)
      : this.db
          .prepare(
            `UPDATE messages
             SET status = 'delivered',
                 delivered_at = COALESCE(delivered_at, ?),
                 last_error = NULL
             WHERE msg_id = ? AND status IN ('delivering', 'queued')`,
          )
          .run(nowIso(), msgId);
    if (Number(res.changes) === 1) {
      this.appendDeliveryLog(msgId, channel, "delivered", detail ?? null);
    }
    return this.getMessageById(msgId)!;
  }

  /**
   * 标记失败：只有 delivering 会回到 queued；acked / replied / delivered 一律不动。
   * 传了 claimToken 时，只有认领仍是这一次才改（也不会走下面“本来就是 queued”的分支）。
   */
  markMessageFailed(msgId: string, channel: string, error: string, claimToken?: string): Message {
    const res = claimToken
      ? this.db
          .prepare(
            `UPDATE messages
             SET status = 'queued', claimed_at = NULL, last_error = ?
             WHERE msg_id = ? AND status = 'delivering' AND claimed_at = ?`,
          )
          .run(error, msgId, claimToken)
      : this.db
          .prepare(
            `UPDATE messages
             SET status = 'queued', claimed_at = NULL, last_error = ?
             WHERE msg_id = ? AND status = 'delivering'`,
          )
          .run(error, msgId);
    if (Number(res.changes) === 1) {
      this.appendDeliveryLog(msgId, channel, "failed", error);
    } else if (!claimToken) {
      // spawn 等路径的消息本来就是 queued：只记录错误，状态不变
      const r2 = this.db
        .prepare(`UPDATE messages SET last_error = ? WHERE msg_id = ? AND status = 'queued'`)
        .run(error, msgId);
      if (Number(r2.changes) === 1) this.appendDeliveryLog(msgId, channel, "failed", error);
    }
    return this.getMessageById(msgId)!;
  }

  /**
   * 适配器主动没推（不算失败）：把 delivering 退回 queued，认领那次不计入投递次数，
   * last_error 写上推迟原因。只动 delivering，其它状态不变。
   */
  deferClaimedMessage(msgId: string, channel: string, reason: string): Message {
    const res = this.db
      .prepare(
        `UPDATE messages
         SET status = 'queued', claimed_at = NULL, last_error = ?,
             delivery_attempts = MAX(delivery_attempts - 1, 0)
         WHERE msg_id = ? AND status = 'delivering'`,
      )
      .run(reason, msgId);
    if (Number(res.changes) === 1) this.appendDeliveryLog(msgId, channel, "queued", reason);
    return this.getMessageById(msgId)!;
  }

  markMessageAcked(msgId: string, note?: string): Message {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE messages
         SET status = CASE WHEN status = 'replied' THEN 'replied' ELSE 'acked' END,
             delivered_at = COALESCE(delivered_at, ?),
             acked_at = COALESCE(acked_at, ?),
             ack_note = COALESCE(?, ack_note)
         WHERE msg_id = ?`,
      )
      .run(now, now, note ?? null, msgId);
    return this.getMessageById(msgId)!;
  }

  markMessageReplied(msgId: string): Message {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE messages
         SET status = 'replied',
             delivered_at = COALESCE(delivered_at, ?),
             acked_at = COALESCE(acked_at, ?),
             replied_at = COALESCE(replied_at, ?)
         WHERE msg_id = ?`,
      )
      .run(now, now, now, msgId);
    return this.getMessageById(msgId)!;
  }

  appendDeliveryLog(
    msgId: string,
    channel: string,
    outcome: DeliveryLogEntry["outcome"],
    detail: string | null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO delivery_log (msg_id, channel, outcome, detail, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(msgId, channel, outcome, detail, nowIso());
  }

  getDeliveryLogs(msgId: string): DeliveryLogEntry[] {
    const rows = this.db
      .prepare(`SELECT * FROM delivery_log WHERE msg_id = ? ORDER BY id ASC`)
      .all(msgId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      msg_id: String(r.msg_id),
      channel: String(r.channel),
      outcome: String(r.outcome) as DeliveryLogEntry["outcome"],
      detail: r.detail == null ? null : String(r.detail),
      created_at: String(r.created_at),
    }));
  }

  isAliasTakenInProject(
    projectName: string,
    alias: string,
    agentKind: AgentKind,
  ): Peer | null {
    const cleanAlias = sanitizeSegment(alias);
    const row = this.findAliasHolder(
      projectName.toLowerCase(),
      agentKind,
      cleanAlias.toLowerCase(),
    );
    return row ? this.rowToPeer(row) : null;
  }

  updateMessageRecipient(msgId: string, toPeerId: string): Message {
    this.db
      .prepare(`UPDATE messages SET to_peer_id = ? WHERE msg_id = ?`)
      .run(toPeerId, msgId);
    return this.getMessageById(msgId)!;
  }

  upsertProject(params: {
    project_name: string;
    agent_kind?: AgentKind;
    native_project_id: string;
    workspace_path?: string | null;
  }): ProjectRecord {
    const agentKind = params.agent_kind ?? "antigravity";
    const projName = deriveProjectName(
      params.workspace_path,
      null,
      params.project_name,
    );
    const now = nowIso();

    // 已有项目的目录不能被别的会话改指向。
    // 任何会话都能用 nuntia_register(project_name=...) 把自己登记到已有项目名下，hook 随后会拿它自己的 cwd
    // 调用本函数；如果直接覆盖，`nuntia_spawn(project=...)` 就会在攻击者的目录里启动。
    // 所以已有项目的 workspace_path 只在原路径已经不存在（项目被搬走了）时才更新。
    // 原路径还在就整行不动（包括 native_project_id，Claude/Codex 的它就是目录），
    // 连“看起来是同一个目录”的情况也不更新：之前按规范化路径判断“相同”时，
    // 可以先传一个指向原目录的 junction/符号链接被判为相同、存进库，再把链接改指向别处，
    // 照样完成改指向；大小写敏感的卷上，只差大小写的另一个目录也会被误判为相同。
    // 那个会话的 peer 仍然以它自报的项目名登记，只是项目表不跟着变。
    // 原路径为空，或这次没带路径（Antigravity 只更新 projectId）时，沿用原来的更新方式。
    const existing = this.db
      .prepare(
        `SELECT workspace_path FROM projects WHERE agent_kind = ? AND project_lower = ?`,
      )
      .get(agentKind, projName.toLowerCase()) as
      | { workspace_path: string | null }
      | undefined;
    if (existing && existing.workspace_path && params.workspace_path && pathStillExists(existing.workspace_path)) {
      return this.resolveProject(projName, agentKind)!;
    }

    this.db
      .prepare(
        `INSERT INTO projects (
          project_lower, agent_kind, project_name, native_project_id, workspace_path, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(agent_kind, project_lower) DO UPDATE SET
          project_name = excluded.project_name,
          native_project_id = excluded.native_project_id,
          workspace_path = COALESCE(excluded.workspace_path, projects.workspace_path),
          updated_at = excluded.updated_at`,
      )
      .run(
        projName.toLowerCase(),
        agentKind,
        projName,
        params.native_project_id,
        params.workspace_path ?? null,
        now,
      );
    return this.resolveProject(projName, agentKind)!;
  }

  resolveProject(
    query: string,
    agentKind: AgentKind = "antigravity",
  ): ProjectRecord | null {
    const raw = query.trim();
    if (!raw) return null;
    const lowered = raw.toLowerCase();

    // 1. Exact project_name (case-insensitive)
    const exact = this.db
      .prepare(
        `SELECT * FROM projects WHERE agent_kind = ? AND project_lower = ?`,
      )
      .get(agentKind, lowered) as Record<string, unknown> | undefined;
    if (exact) return this.rowToProject(exact);

    // 2. Exact native_project_id
    const byId = this.db
      .prepare(
        `SELECT * FROM projects WHERE agent_kind = ? AND native_project_id = ?`,
      )
      .get(agentKind, raw) as Record<string, unknown> | undefined;
    if (byId) return this.rowToProject(byId);

    // 3. Normalized workspace path match
    const normQuery = raw.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const all = this.listProjects(agentKind);
    const byWs = all.find(
      (p) =>
        p.workspace_path &&
        p.workspace_path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() ===
          normQuery,
    );
    if (byWs) return byWs;

    // 4. Derive basename if caller passed a path like /path/to/my-app or d:/my-app
    const derived = deriveProjectName(raw, null, null).toLowerCase();
    const byDerived = this.db
      .prepare(
        `SELECT * FROM projects WHERE agent_kind = ? AND project_lower = ?`,
      )
      .get(agentKind, derived) as Record<string, unknown> | undefined;
    return byDerived ? this.rowToProject(byDerived) : null;
  }

  listProjects(agentKind?: AgentKind): ProjectRecord[] {
    const rows = agentKind
      ? (this.db
          .prepare(
            `SELECT * FROM projects WHERE agent_kind = ? ORDER BY updated_at DESC`,
          )
          .all(agentKind) as Record<string, unknown>[])
      : (this.db
          .prepare(`SELECT * FROM projects ORDER BY updated_at DESC`)
          .all() as Record<string, unknown>[]);
    return rows.map((r) => this.rowToProject(r));
  }

  private rowToProject(row: Record<string, unknown>): ProjectRecord {
    return {
      project_name: String(row.project_name),
      agent_kind: String(row.agent_kind) as AgentKind,
      native_project_id: String(row.native_project_id),
      workspace_path:
        row.workspace_path == null ? null : String(row.workspace_path),
      updated_at: String(row.updated_at),
    };
  }

  private rowToSpawnRequest(row: Record<string, unknown>): SpawnRequest {
    return {
      spawn_id: String(row.spawn_id),
      from_peer_id: String(row.from_peer_id),
      agent_kind: String(row.agent_kind) as AgentKind,
      project_name: String(row.project_name),
      native_project_id: String(row.native_project_id),
      workspace_path:
        row.workspace_path == null ? null : String(row.workspace_path),
      alias: row.alias == null ? null : String(row.alias),
      role: row.role == null ? null : String(row.role),
      tags: parseJsonSafe<string[]>(row.tags_json as string, []),
      title: row.title == null ? null : String(row.title),
      provider: row.provider == null ? null : String(row.provider),
      model: row.model == null ? null : String(row.model),
      effort:
        row.effort != null && isReasoningEffort(String(row.effort))
          ? (String(row.effort) as ReasoningEffort)
          : null,
      permission_mode:
        row.permission_mode != null &&
        isClaudePermissionMode(String(row.permission_mode))
          ? (String(row.permission_mode) as ClaudePermissionMode)
          : null,
      msg_id: String(row.msg_id),
      thread_id: String(row.thread_id),
      status: String(row.status) as SpawnStatus,
      result_peer_id:
        row.result_peer_id == null ? null : String(row.result_peer_id),
      result_native_id:
        row.result_native_id == null ? null : String(row.result_native_id),
      error: row.error == null ? null : String(row.error),
      created_at: String(row.created_at),
      completed_at: row.completed_at == null ? null : String(row.completed_at),
    };
  }

  createSpawnRequest(params: {
    from_peer_id: string;
    agent_kind: AgentKind;
    project_name: string;
    native_project_id: string;
    workspace_path: string | null;
    alias: string | null;
    role: string | null;
    tags: string[];
    title: string | null;
    provider?: string | null;
    model: string | null;
    effort?: ReasoningEffort | null;
    permission_mode?: ClaudePermissionMode | null;
    msg_id: string;
    thread_id: string;
  }): SpawnRequest {
    const effort = params.effort ?? null;
    if (effort !== null && !isReasoningEffort(effort)) {
      throw new Error(
        `Invalid reasoning effort "${String(effort)}". Supported values: ${REASONING_EFFORTS.join(", ")}.`,
      );
    }
    const permissionMode = params.permission_mode ?? null;
    if (permissionMode !== null && !isClaudePermissionMode(permissionMode)) {
      throw new Error(
        `Invalid permission_mode "${String(permissionMode)}". Supported values: ${CLAUDE_PERMISSION_MODES.join(", ")}.`,
      );
    }
    const spawnId = generateId("spw");
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO spawn_requests (
          spawn_id, from_peer_id, agent_kind, project_name, native_project_id,
          workspace_path, alias, role, tags_json, title, provider, model, effort,
          permission_mode, msg_id, thread_id, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        spawnId,
        params.from_peer_id,
        params.agent_kind,
        params.project_name,
        params.native_project_id,
        params.workspace_path,
        params.alias,
        params.role,
        JSON.stringify(params.tags),
        params.title,
        params.provider ?? null,
        params.model,
        effort,
        permissionMode,
        params.msg_id,
        params.thread_id,
        now,
      );
    return this.getSpawnRequest(spawnId)!;
  }

  getSpawnRequest(spawnId: string): SpawnRequest | null {
    const row = this.db
      .prepare(`SELECT * FROM spawn_requests WHERE spawn_id = ?`)
      .get(spawnId) as Record<string, unknown> | undefined;
    return row ? this.rowToSpawnRequest(row) : null;
  }

  listPendingSpawnRequests(agentKind?: AgentKind, limit = 10): SpawnRequest[] {
    const rows = agentKind
      ? (this.db
          .prepare(
            `SELECT * FROM spawn_requests WHERE agent_kind = ? AND status = 'pending' ORDER BY created_at ASC LIMIT ?`,
          )
          .all(agentKind, limit) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT * FROM spawn_requests WHERE status = 'pending' ORDER BY created_at ASC LIMIT ?`,
          )
          .all(limit) as Record<string, unknown>[]);
    return rows.map((r) => this.rowToSpawnRequest(r));
  }

  claimSpawnRequest(spawnId: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE spawn_requests SET status = 'spawning' WHERE spawn_id = ? AND status = 'pending'`,
      )
      .run(spawnId);
    return Number(res.changes ?? 0) === 1;
  }

  markSpawnCompleted(
    spawnId: string,
    resultPeerId: string,
    resultNativeId: string,
  ): SpawnRequest {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE spawn_requests
         SET status = 'completed',
             result_peer_id = ?,
             result_native_id = ?,
             error = NULL,
             completed_at = ?
         WHERE spawn_id = ?`,
      )
      .run(resultPeerId, resultNativeId, now, spawnId);
    return this.getSpawnRequest(spawnId)!;
  }

  markSpawnFailed(spawnId: string, error: string): SpawnRequest {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE spawn_requests
         SET status = 'failed',
             error = ?,
             completed_at = ?
         WHERE spawn_id = ?`,
      )
      .run(error, now, spawnId);
    return this.getSpawnRequest(spawnId)!;
  }
}
