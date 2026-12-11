# Starts the backend or the Vite dev server, or runs the GPU-free checks, with this
# checkout's ports and Python env (see .worktree-env.ps1). replay-backend answers every
# /api/demo question from recordings, so the demo can be clicked through without the GPU.
param(
    [Parameter(Mandatory)]
    [ValidateSet('backend', 'replay-backend', 'frontend', 'test')]
    [string]$Target
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
Set-Location -LiteralPath $root
if (-not (Test-Path -LiteralPath '.worktree-env.ps1')) { & (Join-Path $PSScriptRoot 't3-worktree-setup.ps1') }
. .\.worktree-env.ps1

switch ($Target) {
    'backend' { python -m uvicorn backend.main:app --host 127.0.0.1 --port $env:PIERCE_API_PORT }
    'replay-backend' {
        $env:PIERCE_DEMO_SOURCE = 'replay'
        python -m uvicorn backend.main:app --host 127.0.0.1 --port $env:PIERCE_API_PORT
    }
    'frontend' { pnpm --dir frontend dev }
    'test' {
        python -m unittest discover -s backend/tests -v
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        pnpm --dir frontend build
    }
}
exit $LASTEXITCODE
