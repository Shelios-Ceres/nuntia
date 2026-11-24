import { AntigravityAdapter } from "./antigravity.js";
import { ClaudeAdapter } from "./claude.js";
import { CodexAdapter } from "./codex.js";
import { T3CodeAdapter } from "./t3code.js";
import type { AgentAdapter, AgentKind } from "../core/types.js";

export class AdapterRegistry {
  private readonly adapters = new Map<AgentKind, AgentAdapter>();

  constructor(initial?: AgentAdapter[]) {
    const list = initial ?? [
      new AntigravityAdapter(),
      new CodexAdapter(),
      new ClaudeAdapter(),
      new T3CodeAdapter(),
    ];
    for (const adapter of list) {
      this.register(adapter);
    }
  }

  register(adapter: AgentAdapter): void {
    this.adapters.set(adapter.kind, adapter);
  }

  get(kind: AgentKind): AgentAdapter | undefined {
    return this.adapters.get(kind);
  }

  listKinds(): AgentKind[] {
    return Array.from(this.adapters.keys());
  }
}
