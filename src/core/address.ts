import { isAgentKind, type AgentKind } from "./types.js";

/**
 * 地址里 agent 前缀的简写。输入时 `agy:`、`t3:`（遗留，只用于解析旧地址）和完整的 agent_kind 都认；
 * 输出统一用完整的 agent_kind，和 peer_id 的前缀一致。
 */
const ADDRESS_KIND_SHORTHANDS: Record<string, AgentKind> = {
  agy: "antigravity",
  t3: "t3code", // 遗留，只读
};

/**
 * 地址格式集中在这里：`<agent_kind>:<项目>/<别名>`，例如 `claude:Nuntia/Nuntia-Lead`。
 * 同一项目里不同 agent 可以用同一个别名，地址靠 agent 前缀区分。
 * 不传 agentKind 时返回旧格式 `<项目>/<别名>`。
 */
export function formatQualifiedAlias(
  projectName: string,
  alias: string,
  agentKind?: AgentKind,
): string {
  const proj = projectName.trim() || "global";
  return agentKind ? `${agentKind}:${proj}/${alias}` : `${proj}/${alias}`;
}

/**
 * 解析带 agent 前缀的地址 `<agent>:<项目>/<别名>`（可带前导 `@`）。
 * 只有冒号前是已知的 agent（或简写 agy、t3），且冒号后、第一个 `/` 前的项目段不含冒号时才算；
 * 否则返回 null，交给旧的 `<项目>/<别名>` 解析。别名里可以含冒号，例如 `agy:Nuntia`。
 */
export function parseAgentAddress(
  raw: string,
): { agent_kind: AgentKind; project: string; alias: string } | null {
  const stripped = raw.trim().replace(/^@+/, "");
  const colonIdx = stripped.indexOf(":");
  const slashIdx = stripped.indexOf("/");
  if (colonIdx <= 0 || slashIdx < 0 || colonIdx > slashIdx) return null;
  const prefix = stripped.slice(0, colonIdx).trim().toLowerCase();
  const kind: AgentKind | null = isAgentKind(prefix)
    ? prefix
    : (ADDRESS_KIND_SHORTHANDS[prefix] ?? null);
  if (!kind) return null;
  const project = stripped.slice(colonIdx + 1, slashIdx).trim();
  const alias = stripped.slice(slashIdx + 1).trim();
  if (!project || !alias) return null;
  return { agent_kind: kind, project, alias };
}
