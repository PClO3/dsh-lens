# dsh-cu-lens 安装脚本（可回滚）
#
# 做的事：
#   1) 确认 DSH 没在运行、目标插件目录不存在、DSH runtime python 存在；
#   2) 备份 profile 补丁到 cordis.patch.yml.bak-<时间戳>；
#   3) 把插件目录复制到 <DSH_HOME>\plugins\dsh-cu-lens（排除缓存、测试与隐藏目录）；
#   4) 在 profiles\desktop\cordis.patch.yml 的 computer-use 预设末尾追加 cu-lens 条目；
#   5) 写后校验；失败时提示用备份恢复。
#
# 用法（在仓库根目录）：
#   powershell -ExecutionPolicy Bypass -File tools\install_to_dsh.ps1
# 回滚：
#   Copy-Item "<DSH_HOME>\profiles\desktop\cordis.patch.yml.bak-<时间戳>" "<DSH_HOME>\profiles\desktop\cordis.patch.yml" -Force
#   Remove-Item "<DSH_HOME>\plugins\dsh-cu-lens" -Recurse -Force
#
param(
  [string]$Source = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
  [string]$DshHome = (Join-Path $env:USERPROFILE '.dsh'),
  [string]$PythonPath = ''
)

if (-not $PythonPath) {
  $PythonPath = Join-Path $DshHome 'dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe'
}

$ErrorActionPreference = 'Stop'

function Fail([string]$msg) { Write-Error $msg; exit 1 }

# 1) 前置检查
$running = Get-Process -ErrorAction SilentlyContinue | Where-Object {
  ($_.ProcessName -match 'DeepSeek') -or ($_.Path -and $_.Path -match 'DeepSeek')
}
if ($running) {
  Fail ("DSH 正在运行（{0}），先完全关闭再装。" -f (($running | Select-Object -ExpandProperty ProcessName) -join ', '))
}
if (-not (Test-Path $Source)) { Fail "插件源目录不存在：$Source" }
if (-not (Test-Path $PythonPath)) { Fail "DSH runtime Python 不存在：$PythonPath" }

$plugins = Join-Path $DshHome 'plugins'
$dest = Join-Path $plugins 'dsh-cu-lens'
$patch = Join-Path $DshHome 'profiles\desktop\cordis.patch.yml'
if (-not (Test-Path $plugins)) { Fail "找不到插件目录：$plugins" }
if (-not (Test-Path $patch)) { Fail "找不到 profile 补丁：$patch" }
if (Test-Path $dest) { Fail "目标已存在，停止以免覆盖：$dest" }

# 2) 备份
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = "$patch.bak-$stamp"
Copy-Item $patch $backup -Force
Write-Host "已备份：$backup"

# 3) 复制（排除缓存、测试与本机隐藏目录）
New-Item -ItemType Directory -Path $dest | Out-Null
robocopy $Source $dest /E /XD '__pycache__' 'test-engine' 'test' '.git' '_*' '/XF' '*.pyc' '.state.json' /NFL /NDL /NJH /NJS | Out-Null
if ($LASTEXITCODE -ge 8) { Fail "robocopy 失败（exit=$LASTEXITCODE），请用备份恢复补丁并删除 $dest" }
Write-Host "已复制插件：$dest"

# 4) 追加 preset 条目（仅当文件末尾是 cu-n1 的 config，说明 computer-use 预设是最后一个块）
$lastLines = (Get-Content $patch -Tail 4) -join "`n"
if ($lastLines -notmatch 'auditPath' -or $lastLines -notmatch 'cu-n1') {
  Fail "profile 补丁末尾不是预期的 cu-n1 配置块，拒绝盲插。请手工安装（见 docs/INSTALL.md）。"
}
$text = Get-Content $patch -Raw
if ($text -match '(?m)^\s*-\s*id:\s*cu-lens\s*$') {
  Fail "profile 补丁里已有 cu-lens，停止以免重复。"
}

$pluginUrl = 'file:///' + ((Join-Path $dest 'index.js') -replace '\\', '/')
$storageHome = (Join-Path $DshHome 'storages\cu-lens') -replace '\\', '/'
$block = @"

          - id: cu-lens
            name: $pluginUrl
            config:
              pythonPath: '$($PythonPath -replace '\\','/')'
              home: '$storageHome'
"@
Add-Content -Path $patch -Value $block -Encoding utf8

# 5) 写后校验
$new = Get-Content $patch -Raw
if ($new -notmatch 'id: cu-lens' -or $new -notmatch 'dsh-cu-lens/index.js') {
  Fail "写入后校验失败。用备份恢复：$backup，并删除 $dest"
}
Write-Host "已追加 preset 条目：cu-lens"
Write-Host "完成。回滚命令："
Write-Host ("  Copy-Item '{0}' '{1}' -Force" -f $backup, $patch)
Write-Host ("  Remove-Item '{0}' -Recurse -Force" -f $dest)
