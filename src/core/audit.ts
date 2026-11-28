import fs from "node:fs";
import path from "node:path";
import { getNuntiaHome } from "./paths.js";
import { HEADLESS_DEFERRED_PREFIX, HEADLESS_DEFERRED_REASON, type PushResult } from "./types.js";

/**
 * 审计日志：<NUNTIA_HOME>/logs/spawn-audit.log，只追加，每行一个 JSON 对象。
 * 用 JSON 是为了让字段里的换行、分隔符都被转义，没法伪造出额外的日志行。
 * 返回是否写成功：需要审计的操作写不进日志就不放行。
 */
export function appendAuditLine(entry: Record<string, unknown>): boolean {
  try {
    const dir = path.join(getNuntiaHome(), "logs");
    fs.mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n";
    fs.appendFileSync(path.join(dir, "spawn-audit.log"), line, "utf8");
    return true;
  } catch {
    return false;
  }
}

/** 恢复已退出会话（headless resume）前写的审计行。返回是否写成功；失败就不能恢复。 */
export function appendHeadlessResumeAudit(entry: {
  from: string;
  from_peer_id: string;
  to_peer_id: string;
  agent_kind: string;
  workspace: string | null;
  permission_mode: string;
  msg_id: string;
}): boolean {
  return appendAuditLine({ event: "headless_resume", ...entry });
}

/** allow_headless_resume 关闭（或审计写不进去）时，push 返回的“已入队，未恢复运行”结果。 */
export function headlessResumeDeferred(channel: string, why?: string): PushResult {
  return {
    ok: false,
    deferred: true,
    channel,
    error: `${HEADLESS_DEFERRED_PREFIX}${why ?? HEADLESS_DEFERRED_REASON}`,
  };
}
