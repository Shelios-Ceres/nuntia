// 由 `node --import` 在每个测试进程最先加载：把只影响“读 Antigravity 归档状态”的数据目录指到一个不存在的路径，
// 这样测试和它起的 MCP / CLI 子进程（继承 process.env）都不会去读真实的 ~/.gemini/antigravity。
// 需要模拟 agy 数据的测试自己再覆盖 NUNTIA_ANTIGRAVITY_DATA_DIR 或 NUNTIA_GEMINI_HOME。
import os from "node:os";
import path from "node:path";

if (!process.env.NUNTIA_ANTIGRAVITY_DATA_DIR) {
  process.env.NUNTIA_ANTIGRAVITY_DATA_DIR = path.join(os.tmpdir(), "nuntia-test-no-antigravity-data");
}
