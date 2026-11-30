// correctness-fixes.test.mjs 的辅助进程（不是测试文件）：
// 在同一个库里并发登记一批不带别名的 peer，用来复现自动编号撞 UNIQUE 的竞态。
// 用法：node alias-race-worker.mjs <dbPath> <blobsDir> <project> <prefix> <count>
import { NuntiaStore } from "../dist/core.mjs";

const [dbPath, blobsDir, project, prefix, countRaw] = process.argv.slice(2);
const store = new NuntiaStore({ dbPath, blobsDir });
const errors = [];
for (let i = 0; i < Number(countRaw); i += 1) {
  try {
    store.upsertPeer({
      agent_kind: "claude",
      native_id: `${prefix}-${i}`,
      project_name: project,
    });
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }
}
store.close();
console.log(JSON.stringify({ errors }));
process.exit(errors.length === 0 ? 0 : 1);
