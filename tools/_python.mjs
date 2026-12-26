// tools/_python.mjs · verify 工具 / bench / run_tests 共用的 Python 候选发现与探测
//
// 为什么要单独探测：本机有三份 Python——
//   1) DSH 桌面端自带（<安装目录>/resources/runtime/*/dependencies/python/python.exe，Medium IL）→ 验证工具首选；
//   2) ~/.dsh/dsh-runtimes 那份带 Low IL 标签：写不了工作区临时目录（WinError 5）、真实键鼠被拦，大图单测会卡；
//   3) PATH 里的 python 可能缺 numpy/Pillow。
// 所以先按候选顺序探测（能 import PIL + numpy），显式 CU_LENS_PYTHON 永远最优先。

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

export function isWindows() {
  return process.platform === 'win32';
}

/** 运行中的 DSH 桌面端自带的 Python（Medium IL）；没开 DSH / 非 Windows 返回空数组。 */
export function findDshAppPythons() {
  const out = [];
  if (!isWindows()) return out;
  const push = (p) => {
    if (p && existsSync(p) && !out.includes(p)) out.push(p);
  };

  // 1) DSH profile 里显式配的 pythonPath（如 cu-lens 的配置；UTF-8 文本直接读，不受控制台编码影响）
  try {
    const dshHome = process.env.DSH_HOME && process.env.DSH_HOME.trim() ? process.env.DSH_HOME.trim() : path.join(os.homedir(), '.dsh');
    const profile = path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml');
    if (existsSync(profile)) {
      const text = readFileSync(profile, 'utf8');
      for (const m of text.matchAll(/pythonPath:\s*['"]?([^'"\r\n]+?)['"]?\s*$/gm)) push(String(m[1]).trim());
    }
  } catch {
    // 读不到 profile 不影响后面的探测
  }

  // 2) 运行中的 DSH 桌面端安装目录下 resources/runtime/*/dependencies/python/（PowerShell 输出强制 UTF-8，避免中文路径乱码）
  let exe = '';
  try {
    const ps = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; (Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path)";
    const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 6000, windowsHide: true });
    exe = String(r.stdout ?? '').trim().split(/\r?\n/)[0].trim();
  } catch {
    exe = '';
  }
  if (exe && existsSync(exe)) {
    const rt = path.join(path.dirname(exe), 'resources', 'runtime');
    if (existsSync(rt)) {
      try {
        const names = readdirSync(rt).sort((a, b) => (a === 'primary-runtime' ? -1 : b === 'primary-runtime' ? 1 : String(a).localeCompare(String(b))));
        for (const name of names) push(path.join(rt, String(name), 'dependencies', 'python', isWindows() ? 'python.exe' : 'python'));
      } catch {
        // 读不了就当没有
      }
    }
  }
  return out;
}

/** 这个解释器能不能跑引擎单测（至少能 import PIL + numpy）；带超时，避免卡死的解释器拖住探测。 */
export function probePython(cmd, { timeoutMs = 20000, cwd } = {}) {
  if (!cmd) return false;
  try {
    const r = spawnSync(cmd, ['-c', "import PIL, numpy; print('LENS_PY_OK')"], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      ...(cwd ? { cwd } : {}),
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    return r.status === 0 && String(r.stdout ?? '').includes('LENS_PY_OK');
  } catch {
    return false;
  }
}
