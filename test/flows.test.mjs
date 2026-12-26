// dsh-lens · 放权 2.0 流程工具通用框架验收测试（附录 B 84 例 + 故障注入表 14 行）
//
// 运行：node test/flows.test.mjs
// 末行输出 RESULT flows pass=N fail=M 与 RESULT flows-cases pass=84 fail=0（全组齐备时）。

import { createSuite } from './flows/harness.mjs';
import { registerGroupA } from './flows/groupA.mjs';

const suite = createSuite();
const registeredGroups = [];

async function registerGroup(fn, name) {
  if (typeof fn !== 'function') return;
  registeredGroups.push(name);
  fn(suite);
}

await registerGroup(registerGroupA, 'A');

// 后续阶段按 P1 → P4 依次注册 B–H 与故障注入模块（动态存在才加载，保证 P0–P3 每阶段可独立跑对应组）。
const OPTIONAL_GROUPS = [
  ['B', './flows/groupB.mjs', 'registerGroupB'],
  ['C', './flows/groupC.mjs', 'registerGroupC'],
  ['D', './flows/groupD.mjs', 'registerGroupD'],
  ['E', './flows/groupE.mjs', 'registerGroupE'],
  ['F', './flows/groupF.mjs', 'registerGroupF'],
  ['G', './flows/groupG.mjs', 'registerGroupG'],
  ['H', './flows/groupH.mjs', 'registerGroupH'],
  ['FI', './flows/faults.mjs', 'registerFaults'],
];

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
for (const [gName, rel, exportName] of OPTIONAL_GROUPS) {
  const p = path.join(HERE, 'flows', path.basename(rel));
  if (!fs.existsSync(p)) continue;
  const mod = await import(pathToFileURL(p).href);
  await registerGroup(mod[exportName], gName);
}

const summary = await suite.run();
const fiResults = summary.results.filter((r) => r.group === 'FI');
const fiPass = fiResults.filter((r) => r.ok).length;
console.log(`RESULT flows-cases pass=${summary.idPass} count=${summary.idCount}`);
console.log(`RESULT flows-fault-injection pass=${fiPass} total=${fiResults.length}`);
console.log(`RESULT flows pass=${summary.pass} fail=${summary.fail}`);

const all84Expected = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].every((g) => registeredGroups.includes(g));
if (all84Expected && summary.idCount !== 84) {
  console.error(`期望 84 个用例 ID，实际 ${summary.idCount}`);
  process.exit(1);
}
process.exit(summary.fail > 0 ? 1 : 0);
