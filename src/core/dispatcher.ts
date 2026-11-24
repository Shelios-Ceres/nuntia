import fs from "node:fs";
import path from "node:path";
import { ensureNuntiaDirs } from "./paths.js";
import type { AgentKind } from "./types.js";

export interface DispatcherHeartbeat {
  pid: number;
  agent_kind: AgentKind;
  updated_at: string;
  has_ls_env: boolean;
}

export function getHeartbeatPath(agentKind: AgentKind): string {
  const { homeDir } = ensureNuntiaDirs();
  return path.join(homeDir, `dispatcher-${agentKind}.heartbeat.json`);
}

export function writeDispatcherHeartbeat(agentKind: AgentKind): DispatcherHeartbeat {
  const hb: DispatcherHeartbeat = {
    pid: process.pid,
    agent_kind: agentKind,
    updated_at: new Date().toISOString(),
    has_ls_env:
      agentKind === "antigravity"
        ? Boolean(process.env.ANTIGRAVITY_LS_ADDRESS)
        : true,
  };
  const filePath = getHeartbeatPath(agentKind);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(hb), "utf8");
  fs.renameSync(tmpPath, filePath);
  return hb;
}

export function readDispatcherHeartbeat(
  agentKind: AgentKind,
): DispatcherHeartbeat | null {
  try {
    const raw = fs.readFileSync(getHeartbeatPath(agentKind), "utf8");
    return JSON.parse(raw) as DispatcherHeartbeat;
  } catch {
    return null;
  }
}

export function isDispatcherAlive(
  agentKind: AgentKind,
  maxAgeMs = 5_000,
): boolean {
  const hb = readDispatcherHeartbeat(agentKind);
  if (!hb || !hb.has_ls_env) return false;
  const age = Date.now() - Date.parse(hb.updated_at);
  return Number.isFinite(age) && age >= -2_000 && age <= maxAgeMs;
}
