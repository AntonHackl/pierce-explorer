# Prepares a checkout (normally a new T3 worktree) for development. Safe to rerun.
#
# - Initialises the Pierce submodules from the main checkout's objects (no download).
# - Reuses the shared Conda env pierce_windows_build while the env spec and backend
#   requirements match the main checkout; otherwise clones it into .conda (hardlinked).
# - Copies the native Pierce binaries (build/bin) from the main checkout when the
#   Pierce commit matches and the main checkout's Pierce is clean; otherwise rebuild.
# - Points PIERCE_DEMO_DIR at the main checkout's .demo, so prepared data is shared.
# - Gives each worktree its own port slot N: backend 8742+N, Vite 5742+N.
#   The main checkout keeps 8742 and 5742.
# - Installs frontend dependencies from the pnpm store (hardlinks).
# - Writes .worktree-env.ps1 / .worktree-env.sh, which activate the env and set all of this.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
Set-Location -LiteralPath $root

$gitDir = git rev-parse --path-format=absolute --git-dir
$commonDir = git rev-parse --path-format=absolute --git-common-dir
$isMain = $gitDir -eq $commonDir
$main = Split-Path $commonDir -Parent
$sharedEnv = 'pierce_windows_build'

function Get-SlotPorts([int]$Slot) {
    # Slot 0 is the main checkout's fixed pair (also the defaults in frontend/vite.config.ts).
    return @((8742 + $Slot), (5742 + $Slot))
}

function Read-Slot([string]$Checkout) {
    $file = Join-Path $Checkout '.worktree-env.ps1'
    if (-not (Test-Path -LiteralPath $file)) { return $null }
    $match = Select-String -LiteralPath $file -Pattern "T3_PORT_SLOT = '(\d+)'" | Select-Object -First 1
    if ($match) { return [int]$match.Matches[0].Groups[1].Value }
    return $null
}

function Get-PortSlot {
    if ($isMain) { return 0 }
    $own = Read-Slot $root
    if ($null -ne $own) { return $own }
    $taken = @{}
    foreach ($line in (git worktree list --porcelain)) {
        if ($line -like 'worktree *') {
            $slot = Read-Slot $line.Substring(9)
            if ($null -ne $slot) { $taken[$slot] = $true }
        }
    }
    $listening = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $_.LocalPort })
    for ($slot = 1; $slot -lt 100; $slot++) {
        if ($taken[$slot]) { continue }
        if (Get-SlotPorts $slot | Where-Object { $listening -contains $_ }) { continue }
        return $slot
    }
    throw 'No free port slot between 1 and 99.'
}

function Find-Executable([string]$Name, [string[]]$Fallbacks) {
    $command = Get-Command $Name -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    # T3 may have started before a tool joined PATH; look in the persisted user PATH too.
    foreach ($dir in ([Environment]::GetEnvironmentVariable('Path', 'User') -split ';')) {
        if ($dir -and (Test-Path -LiteralPath (Join-Path $dir $Name))) { return (Join-Path $dir $Name) }
    }
    foreach ($path in $Fallbacks) { if (Test-Path -LiteralPath $path) { return $path } }
    return $null
}

function Get-Hash([string]$Path) {
    # Compares content regardless of line endings: checkouts can differ in CRLF/LF.
    if (-not (Test-Path -LiteralPath $Path)) { return '' }
    $text = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $Path).Path) -replace "`r", ''
    $bytes = [Text.Encoding]::UTF8.GetBytes($text.TrimEnd())
    return [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($bytes))
}

function ConvertTo-BashPath([string]$Path) {
    $path = $Path -replace '\\', '/'
    if ($path -match '^([A-Za-z]):/(.*)$') { return '/' + $Matches[1].ToLower() + '/' + $Matches[2] }
    return $path
}

function Write-Utf8NoBom([string]$Path, [string[]]$Lines, [string]$NewLine) {
    [IO.File]::WriteAllText($Path, (($Lines -join $NewLine) + $NewLine), (New-Object Text.UTF8Encoding $false))
}

$conda = Find-Executable 'conda.exe' @((Join-Path $env:USERPROFILE 'miniconda3\Scripts\conda.exe'))
if (-not $conda) { throw 'conda.exe not found.' }

# 1. Pierce submodules, borrowing objects from the main checkout instead of downloading them.
if (-not (Test-Path -LiteralPath 'Pierce\.git')) {
    $reference = Join-Path $commonDir 'modules\Pierce'
    if (-not $isMain -and (Test-Path -LiteralPath $reference)) {
        git submodule update --init --reference $reference --dissociate Pierce
    } else {
        git submodule update --init Pierce
    }
    if ($LASTEXITCODE -ne 0) { throw 'Could not initialise the Pierce submodule.' }
}
$nested = Join-Path $commonDir 'modules\Pierce\modules\baselines\tdbase'
if (-not $isMain -and (Test-Path -LiteralPath $nested) -and -not (Test-Path -LiteralPath 'Pierce\baselines\tdbase\.git')) {
    git -C Pierce submodule update --init --reference $nested --dissociate baselines/tdbase
    if ($LASTEXITCODE -ne 0) { Write-Warning 'Could not initialise Pierce/baselines/tdbase (only needed for the WSL baselines).' }
}

# 2. Python environment.
$envRef = $sharedEnv
$specs = @('Pierce\pierce\environment-windows.yml', 'backend\requirements.txt', 'backend\requirements-dev.txt')
$changed = @()
if (-not $isMain) { $changed = @($specs | Where-Object { (Get-Hash $_) -ne (Get-Hash (Join-Path $main $_)) }) }
if ($changed.Count -gt 0 -or (Test-Path -LiteralPath '.conda\conda-meta')) {
    $envRef = Join-Path $root '.conda'
    if (-not (Test-Path -LiteralPath '.conda\conda-meta')) {
        Write-Host "Environment spec differs from the main checkout ($($changed -join ', ')); cloning $sharedEnv into .conda"
        & $conda create --yes --quiet --prefix $envRef --clone $sharedEnv
        if ($LASTEXITCODE -ne 0) { throw 'conda create --clone failed.' }
    }
    & $conda env update --quiet --prefix $envRef --file 'Pierce\pierce\environment-windows.yml'
    if ($LASTEXITCODE -ne 0) { throw 'conda env update failed.' }
    & (Join-Path $envRef 'python.exe') -m pip install --quiet -r 'backend\requirements-dev.txt'
    if ($LASTEXITCODE -ne 0) { throw 'pip install failed.' }
}

# 3. Native Pierce binaries.
$rebuild = $false
if (-not $isMain) {
    $commit = git -C Pierce rev-parse HEAD
    $mainCommit = git -C (Join-Path $main 'Pierce') rev-parse HEAD
    $mainDirty = git -C (Join-Path $main 'Pierce') status --porcelain --untracked-files=no
    foreach ($component in 'query', 'preprocess') {
        $target = "Pierce\pierce\$component\build\bin"
        if (Test-Path -LiteralPath $target) { continue }
        $source = Join-Path $main $target
        if ($commit -eq $mainCommit -and -not $mainDirty -and (Test-Path -LiteralPath $source)) {
            robocopy $source $target /E /NFL /NDL /NJH /NJS /NP | Out-Null
            if ($LASTEXITCODE -ge 8) { throw "Copying $source failed." }
            Write-Host "Copied Pierce $component binaries from the main checkout."
        } else {
            $rebuild = $true
        }
    }
}

# 4. Ports, shared data, compiler cache, and the env files.
$slot = Get-PortSlot
$apiPort, $webPort = Get-SlotPorts $slot
$sccache = Find-Executable 'sccache.exe' @()
$demo = if ($isMain) { $null } else { Join-Path $main '.demo' }

$ps = @(
    '# Generated by scripts/t3-worktree-setup.ps1. Load with: . .\.worktree-env.ps1',
    "`$env:T3_PORT_SLOT = '$slot'",
    "`$env:PIERCE_API_PORT = '$apiPort'",
    "`$env:PIERCE_WEB_PORT = '$webPort'",
    "`$env:PIERCE_CONDA_ENV = '$envRef'"
)
$sh = @(
    '# Generated by scripts/t3-worktree-setup.ps1. Load with: source .worktree-env.sh',
    "export T3_PORT_SLOT=$slot",
    "export PIERCE_API_PORT=$apiPort",
    "export PIERCE_WEB_PORT=$webPort",
    "export PIERCE_CONDA_ENV='$($envRef -replace '\\', '/')'"
)
if ($demo) {
    $ps += "`$env:PIERCE_DEMO_DIR = '$demo'"
    $sh += "export PIERCE_DEMO_DIR='$($demo -replace '\\', '/')'"
}
if ($sccache) {
    # Absolute path, so shells started before sccache joined PATH use it too. Skipped if it moves.
    # C++ only: sccache breaks CMake's nvcc check (shared PDB), and Pierce has few .cu files.
    $ps += "if (Test-Path -LiteralPath '$sccache') { `$env:CMAKE_CXX_COMPILER_LAUNCHER = '$sccache' }"
    $ps += 'Remove-Item Env:CMAKE_CUDA_COMPILER_LAUNCHER -ErrorAction SilentlyContinue'
    # Strip this checkout's path from compiler commands so other worktrees hit the same cache entries.
    $ps += "`$env:SCCACHE_BASEDIRS = '$root'"
    $shSccache = $sccache -replace '\\', '/'
    $sh += "if [ -f '$shSccache' ]; then export CMAKE_CXX_COMPILER_LAUNCHER='$shSccache'; fi"
    $sh += 'unset CMAKE_CUDA_COMPILER_LAUNCHER'
    $sh += "export SCCACHE_BASEDIRS='$root'"
}
$ps += "(& '$conda' shell.powershell activate '$envRef') -join [Environment]::NewLine | Invoke-Expression"
$sh += "eval `"`$('$(ConvertTo-BashPath $conda)' shell.bash activate '$($envRef -replace '\\', '/')')`""
Write-Utf8NoBom (Join-Path $root '.worktree-env.ps1') $ps "`r`n"
Write-Utf8NoBom (Join-Path $root '.worktree-env.sh') $sh "`n"
Write-Host "Port slot $slot - backend http://127.0.0.1:$apiPort, Vite http://127.0.0.1:$webPort; Python env $envRef"
if ($demo) { Write-Host "Prepared data: $demo (PIERCE_DEMO_DIR)" }

# 5. Frontend dependencies.
pnpm --dir frontend install --frozen-lockfile --prefer-offline
if ($LASTEXITCODE -ne 0) { throw 'pnpm install failed.' }

if ($rebuild) {
    Write-Warning ('Pierce differs from the main checkout''s build. Build it with: ' +
        '. .\.worktree-env.ps1; .\Pierce\build_windows.ps1 -Environment $env:PIERCE_CONDA_ENV')
}
Write-Host 'Worktree ready.'
exit 0
