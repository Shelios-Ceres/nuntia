import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensureNuntiaDirs } from "./paths.js";
import { sha256Text } from "./envelope.js";
import {
  AGENT_KINDS,
  CLAUDE_PERMISSION_MODES,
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
  type PeerBinding,
  type PeerStatus,
  type ProjectRecord,
  type ReasoningEffort,
  type SpawnRequest,
  type SpawnStatus,
  type Thread,
  type UpsertPeerInput,
} from "./types.js";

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

export function formatQualifiedAlias(projectName: string, alias: string): string {
  const proj = projectName.trim() || "global";
  return `${proj}/${alias}`;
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
  if (agentKind === "t3code") return "t3";
  return agentKind;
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
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
  }

  close(): void {
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS peers (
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
        UNIQUE(project_lower, alias_lower)
      );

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

      CREATE TABLE IF NOT EXISTS peer_bindings (
        provider_kind TEXT NOT NULL,
        provider_native_id TEXT NOT NULL,
        owner_peer_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (provider_kind, provider_native_id)
      );

      CREATE INDEX IF NOT EXISTS idx_peer_bindings_native
        ON peer_bindings(provider_native_id);
      CREATE INDEX IF NOT EXISTS idx_peer_bindings_owner
        ON peer_bindings(owner_peer_id);
    `);

    this.migratePeersTableIfNeeded();
    this.migrateSpawnRequestsIfNeeded();

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_peers_project_alias
        ON peers(project_lower, alias_lower);
      CREATE INDEX IF NOT EXISTS idx_peers_alias_lower
        ON peers(alias_lower);
    `);
  }

  /**
   * Migrates v0.1.0 peers tables (global UNIQUE on alias_lower, missing project_name/topic)
   * to project-scoped UNIQUE(project_lower, alias_lower) without losing any rows.
   */
  private migratePeersTableIfNeeded(): void {
    const info = this.db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'peers'`)
      .get() as { sql?: string } | undefined;
    const ddl = info?.sql ?? "";
    const needsMigration =
      !ddl.includes("project_name") ||
      !ddl.includes("topic") ||
      !ddl.includes("UNIQUE(project_lower, alias_lower)");

    if (!needsMigration) return;

    const existingRows = this.db
      .prepare(`SELECT * FROM peers`)
      .all() as Record<string, unknown>[];

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db.exec(`
        CREATE TABLE peers_v2 (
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
          UNIQUE(project_lower, alias_lower)
        );
      `);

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
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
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
    return {
      peer_id: String(row.peer_id),
      agent_kind: String(row.agent_kind) as AgentKind,
      native_id: String(row.native_id),
      project_name: projectName,
      alias,
      qualified_alias: formatQualifiedAlias(projectName, alias),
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

  private allocateUniqueAliasInProject(
    projectName: string,
    base: string,
    excludePeerId?: string,
  ): string {
    const cleanBase = sanitizeSegment(base);
    const projectLower = projectName.toLowerCase();
    let suffix = 1;

    const checkStmt = this.db.prepare(
      `SELECT peer_id FROM peers WHERE project_lower = ? AND alias_lower = ?`,
    );

    while (true) {
      const candidate = `${cleanBase}-${suffix}`;
      const existing = checkStmt.get(projectLower, candidate.toLowerCase()) as
        | { peer_id: string }
        | undefined;
      if (!existing || existing.peer_id === excludePeerId) {
        return candidate;
      }
      suffix += 1;
    }
  }

  upsertPeer(input: UpsertPeerInput): Peer {
    if (!isAgentKind(input.agent_kind)) {
      throw new Error(
        `Invalid agent_kind "${String(input.agent_kind)}". Must be one of: ${AGENT_KINDS.join(", ")}.`,
      );
    }
    const peerId = canonicalPeerId(input.agent_kind, input.native_id);
    const existing = this.getPeerById(peerId);
    const now = nowIso();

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

    // If user passed "Project/alias" into alias, split cleanly!
    let requestedAlias = input.alias?.trim();
    if (requestedAlias && requestedAlias.includes("/")) {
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

    const projectLower = projectName.toLowerCase();

    let resolvedAlias: string;
    if (requestedAlias && requestedAlias.length > 0) {
      const cleanRequested = sanitizeSegment(requestedAlias);
      const conflict = this.db
        .prepare(
          `SELECT peer_id, project_name, alias FROM peers WHERE project_lower = ? AND alias_lower = ?`,
        )
        .get(projectLower, cleanRequested.toLowerCase()) as
        | { peer_id: string; project_name: string; alias: string }
        | undefined;
      if (conflict && conflict.peer_id !== peerId) {
        throw new Error(
          `Alias "@${projectName}/${cleanRequested}" is already taken in project "${projectName}" by peer "${conflict.peer_id}". Choose another alias.`,
        );
      }
      resolvedAlias = cleanRequested;
    } else if (existing) {
      // Ensure existing alias doesn't collide if project_name just moved from "global" -> real project
      const conflict = this.db
        .prepare(
          `SELECT peer_id FROM peers WHERE project_lower = ? AND alias_lower = ?`,
        )
        .get(projectLower, existing.alias.toLowerCase()) as
        | { peer_id: string }
        | undefined;
      if (conflict && conflict.peer_id !== peerId) {
        resolvedAlias = this.allocateUniqueAliasInProject(
          projectName,
          existing.alias,
          peerId,
        );
      } else {
        resolvedAlias = existing.alias;
      }
    } else {
      resolvedAlias = this.allocateUniqueAliasInProject(
        projectName,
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
          now,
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
          now,
          JSON.stringify(mergedMeta),
        );
    }

    return this.getPeerById(peerId)!;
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
    if (rows.length > 1) {
      const t3Row = rows.find((r) => String(r.agent_kind) === "t3code");
      if (t3Row) return this.rowToPeer(t3Row);
    }
    return null;
  }

  private formatCandidateList(rows: Record<string, unknown>[]): string {
    return rows
      .map((r) => {
        const p = this.rowToPeer(r);
        const topicPart = p.topic ? ` topic="${p.topic.slice(0, 40)}"` : "";
        return `@${p.qualified_alias} (${p.peer_id}${topicPart})`;
      })
      .join(", ");
  }

  resolvePeer(query: string): Peer | null {
    const raw = query.trim();
    if (!raw) return null;
    const stripped = raw.replace(/^@+/, "");

    const promoteIfHosted = (peer: Peer | null): Peer | null => {
      if (!peer || peer.agent_kind === "t3code") return peer;
      const owner = this.resolveOwnerPeerForProvider(
        peer.native_id,
        peer.agent_kind,
      );
      return owner ?? peer;
    };

    // 1. Exact canonical peer_id (also promotes hosted provider IDs to their owning T3 Code peer)
    const byId = this.getPeerById(stripped);
    if (byId) return promoteIfHosted(byId);

    // 1b. Direct provider binding lookup (even if underlying provider wasn't registered as standalone peer)
    const boundOwner = this.resolveOwnerPeerForProvider(stripped);
    if (boundOwner) return boundOwner;

    // 2. Scoped project/alias (e.g. "my-app/reviewer" or "@backend/agy-1")
    if (stripped.includes("/")) {
      const slashIdx = stripped.indexOf("/");
      const proj = stripped.slice(0, slashIdx).trim().toLowerCase();
      const alias = stripped.slice(slashIdx + 1).trim().toLowerCase();
      if (proj && alias) {
        const exactScoped = this.db
          .prepare(
            `SELECT * FROM peers WHERE project_lower = ? AND alias_lower = ?`,
          )
          .get(proj, alias) as Record<string, unknown> | undefined;
        if (exactScoped) return promoteIfHosted(this.rowToPeer(exactScoped));

        // Unique prefix match within that project
        if (alias.length >= 2) {
          const scopedPrefix = this.db
            .prepare(
              `SELECT * FROM peers WHERE project_lower = ? AND alias_lower LIKE ? ORDER BY last_seen_at DESC`,
            )
            .all(proj, `${alias}%`) as Record<string, unknown>[];
          if (scopedPrefix.length === 1) {
            return promoteIfHosted(this.rowToPeer(scopedPrefix[0]));
          }
          if (scopedPrefix.length > 1) {
            throw new Error(
              `Ambiguous target "${query}" in project "${proj}": ${this.formatCandidateList(scopedPrefix)}.`,
            );
          }
        }
        return null;
      }
    }

    const hostedIds = this.listHostedProviderPeerIds();

    // 3. Exact unscoped alias across projects (filter out hosted duplicates first)
    const byAliasAll = this.db
      .prepare(
        `SELECT * FROM peers WHERE alias_lower = ? ORDER BY last_seen_at DESC`,
      )
      .all(stripped.toLowerCase()) as Record<string, unknown>[];
    const byAlias = byAliasAll.filter((r) => !hostedIds.has(String(r.peer_id)));
    if (byAlias.length === 1) return this.rowToPeer(byAlias[0]);
    if (byAlias.length > 1) {
      throw new Error(
        `Ambiguous alias "@${stripped}" exists in multiple projects: ${this.formatCandidateList(byAlias)}. Use "@<project>/${stripped}" or full peer_id to address accurately.`,
      );
    }
    if (byAliasAll.length === 1) return promoteIfHosted(this.rowToPeer(byAliasAll[0]));

    // 4. Exact native_id
    const byNative = this.db
      .prepare(
        `SELECT * FROM peers WHERE native_id = ? ORDER BY last_seen_at DESC`,
      )
      .all(stripped) as Record<string, unknown>[];
    if (byNative.length === 1) return promoteIfHosted(this.rowToPeer(byNative[0]));
    if (byNative.length > 1) {
      throw new Error(
        `Ambiguous native_id "${stripped}" matches multiple peers: ${this.formatCandidateList(byNative)}`,
      );
    }

    // 5. Unique prefix match on native_id or alias (minimum 4 chars)
    if (stripped.length >= 4) {
      const prefixAll = this.db
        .prepare(
          `SELECT * FROM peers WHERE native_id LIKE ? OR alias_lower LIKE ? ORDER BY last_seen_at DESC`,
        )
        .all(`${stripped}%`, `${stripped.toLowerCase()}%`) as Record<string, unknown>[];
      const prefixRows = prefixAll.filter((r) => !hostedIds.has(String(r.peer_id)));
      if (prefixRows.length === 1) return this.rowToPeer(prefixRows[0]);
      if (prefixRows.length > 1) {
        throw new Error(
          `Ambiguous target "${query}" matches multiple peers: ${this.formatCandidateList(prefixRows)}. Specify "@<project>/<alias>" or full peer_id.`,
        );
      }
      if (prefixAll.length === 1) return promoteIfHosted(this.rowToPeer(prefixAll[0]));
    }

    return null;
  }

  listPeers(filter?: {
    agent_kind?: AgentKind;
    project?: string;
    workspace_contains?: string;
    query?: string;
    limit?: number;
    include_hosted?: boolean;
  }): Peer[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (filter?.agent_kind) {
      clauses.push(`agent_kind = ?`);
      params.push(filter.agent_kind);
    }
    if (filter?.project) {
      clauses.push(`project_lower LIKE ?`);
      params.push(`%${filter.project.toLowerCase()}%`);
    }
    if (filter?.workspace_contains) {
      clauses.push(
        `(LOWER(COALESCE(workspace_path, '')) LIKE ? OR LOWER(COALESCE(cwd, '')) LIKE ?)`,
      );
      const q = `%${filter.workspace_contains.toLowerCase()}%`;
      params.push(q, q);
    }
    if (filter?.query) {
      clauses.push(
        `(project_lower LIKE ? OR alias_lower LIKE ? OR LOWER(COALESCE(topic, '')) LIKE ? OR LOWER(COALESCE(role, '')) LIKE ? OR LOWER(COALESCE(summary, '')) LIKE ? OR LOWER(COALESCE(last_user_input, '')) LIKE ? OR LOWER(peer_id) LIKE ?)`,
      );
      const q = `%${filter.query.toLowerCase()}%`;
      params.push(q, q, q, q, q, q, q);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(filter?.limit ?? 50, 200));
    const fetchLimit = filter?.include_hosted ? limit : Math.min(limit * 2 + 20, 400);
    params.push(fetchLimit);

    const rows = this.db
      .prepare(`SELECT * FROM peers ${where} ORDER BY last_seen_at DESC LIMIT ?`)
      .all(...params) as Record<string, unknown>[];

    let peers = rows.map((r) => this.rowToPeer(r));
    if (!filter?.include_hosted) {
      const hostedIds = this.listHostedProviderPeerIds();
      peers = peers.filter((p) => !hostedIds.has(p.peer_id));
    }
    return peers.slice(0, limit);
  }

  ensureThread(params: {
    thread_id?: string;
    subject: string;
    created_by: string;
  }): Thread {
    const now = nowIso();
    const threadId = params.thread_id?.trim() || generateId("thr");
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

  getPendingWakeMessages(agentKind?: AgentKind, limit = 20): Message[] {
    const clauses = [
      `m.status = 'queued'`,
      `m.delivery_mode IN ('wake', 'interrupt')`,
    ];
    const params: (string | number)[] = [];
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

  markMessageDelivering(msgId: string): void {
    this.db
      .prepare(
        `UPDATE messages SET status = 'delivering', delivery_attempts = delivery_attempts + 1 WHERE msg_id = ?`,
      )
      .run(msgId);
  }

  markMessageDelivered(msgId: string, channel: string, detail?: string): Message {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE messages
         SET status = CASE WHEN status IN ('acked', 'replied') THEN status ELSE 'delivered' END,
             delivered_at = COALESCE(delivered_at, ?),
             last_error = NULL
         WHERE msg_id = ?`,
      )
      .run(now, msgId);
    this.appendDeliveryLog(msgId, channel, "delivered", detail ?? null);
    return this.getMessageById(msgId)!;
  }

  markMessageFailed(msgId: string, channel: string, error: string): Message {
    this.db
      .prepare(
        `UPDATE messages
         SET status = CASE WHEN status IN ('delivered', 'acked', 'replied') THEN status ELSE 'queued' END,
             last_error = ?
         WHERE msg_id = ?`,
      )
      .run(error, msgId);
    this.appendDeliveryLog(msgId, channel, "failed", error);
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

  isAliasTakenInProject(projectName: string, alias: string): Peer | null {
    const cleanAlias = sanitizeSegment(alias);
    const row = this.db
      .prepare(
        `SELECT * FROM peers WHERE project_lower = ? AND alias_lower = ?`,
      )
      .get(projectName.toLowerCase(), cleanAlias.toLowerCase()) as
      | Record<string, unknown>
      | undefined;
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

  upsertPeerBinding(
    providerKind: string,
    providerNativeId: string,
    ownerPeerId: string,
  ): PeerBinding {
    const kind = providerKind.trim().toLowerCase();
    const nativeId = providerNativeId.trim();
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO peer_bindings (provider_kind, provider_native_id, owner_peer_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(provider_kind, provider_native_id) DO UPDATE SET
           owner_peer_id = excluded.owner_peer_id,
           updated_at = excluded.updated_at`,
      )
      .run(kind, nativeId, ownerPeerId, now);
    return {
      provider_kind: kind,
      provider_native_id: nativeId,
      owner_peer_id: ownerPeerId,
      updated_at: now,
    };
  }

  resolveOwnerPeerForProvider(
    sessionOrPeerId: string,
    providerKindHint?: string,
  ): Peer | null {
    const raw = sessionOrPeerId.trim().replace(/^@+/, "");
    if (!raw) return null;

    let kind = providerKindHint?.trim().toLowerCase() || "";
    let nativeId = raw;
    const parsed = parseCanonicalPeerId(raw);
    if (parsed) {
      if (parsed.agent_kind === "t3code") {
        return this.getPeerById(canonicalPeerId("t3code", parsed.native_id));
      }
      kind = parsed.agent_kind;
      nativeId = parsed.native_id;
    } else if (!kind) {
      const directT3 = this.getPeerById(canonicalPeerId("t3code", raw));
      if (directT3) return directT3;
    }

    const row = kind
      ? (this.db
          .prepare(
            `SELECT owner_peer_id FROM peer_bindings WHERE provider_kind = ? AND provider_native_id = ? LIMIT 1`,
          )
          .get(kind, nativeId) as { owner_peer_id?: string } | undefined)
      : (this.db
          .prepare(
            `SELECT owner_peer_id FROM peer_bindings WHERE provider_native_id = ? ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(nativeId) as { owner_peer_id?: string } | undefined);

    if (!row?.owner_peer_id) return null;
    return this.getPeerById(row.owner_peer_id);
  }

  listHostedProviderPeerIds(): Set<string> {
    const rows = this.db
      .prepare(`SELECT provider_kind, provider_native_id FROM peer_bindings`)
      .all() as Array<{ provider_kind: string; provider_native_id: string }>;
    const set = new Set<string>();
    for (const r of rows) {
      set.add(`${r.provider_kind}:${r.provider_native_id}`);
    }
    return set;
  }

  listPeerBindings(ownerPeerId?: string): PeerBinding[] {
    const rows = ownerPeerId
      ? (this.db
          .prepare(
            `SELECT * FROM peer_bindings WHERE owner_peer_id = ? ORDER BY updated_at DESC`,
          )
          .all(ownerPeerId) as Record<string, unknown>[])
      : (this.db
          .prepare(`SELECT * FROM peer_bindings ORDER BY updated_at DESC`)
          .all() as Record<string, unknown>[]);
    return rows.map((r) => ({
      provider_kind: String(r.provider_kind),
      provider_native_id: String(r.provider_native_id),
      owner_peer_id: String(r.owner_peer_id),
      updated_at: String(r.updated_at),
    }));
  }
}
