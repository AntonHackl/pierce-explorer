# Pierce Explorer: agent notes

## Environment

- Each T3 chat usually runs in its own git worktree. `scripts/t3-worktree-setup.ps1` prepares it and writes `.worktree-env.ps1` / `.worktree-env.sh` (ignored by git). The main checkout can have them too.
- Load that file before running Python, the backend, Vite or a Pierce build: `. .\.worktree-env.ps1` in PowerShell, `source .worktree-env.sh` in Bash. It activates the right Conda env. If it is missing, run `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/t3-worktree-setup.ps1`.
- Delete worktrees through T3, not with `git worktree remove`: on Windows Git follows the junctions in pnpm's `node_modules` and leaves folders behind.

## Running the demo

- Ports are fixed per checkout. The main checkout always uses backend 8742 and frontend 5742, away from the common defaults (5173, 8000) that other local projects use. A worktree uses `PIERCE_API_PORT` (8742+N) and `PIERCE_WEB_PORT` (5742+N) from its `.worktree-env` file. Vite reads both and proxies `/api` to the backend.
- `scripts/t3-dev.ps1 backend` and `scripts/t3-dev.ps1 frontend` start the servers with this checkout's ports and env; `scripts/t3-dev.ps1 replay-backend` starts the backend so that every `/api/demo` question is answered from recordings, never the GPU. `scripts/t3-dev.ps1 test` runs the unit tests and the frontend build (no GPU). By hand: `python -m uvicorn backend.main:app --host 127.0.0.1 --port $env:PIERCE_API_PORT` from the repository root and `pnpm dev` from `frontend/`, after loading the env file.
- Before starting, check whether a server from this checkout is already listening on its ports and reuse it instead of starting a second one. If something else holds one of them, say so rather than moving the demo to another port; "address in use" does not mean your server is running.

## Dependencies

- Never `pip install` or `conda install` directly: worktrees share the Conda env `pierce_windows_build` with the main checkout. Change `backend/requirements*.txt` or `Pierce/pierce/environment-windows.yml` instead and rerun the setup script; it then clones the env into `.conda` for this worktree. `PIERCE_CONDA_ENV` names the env in use.
- The frontend uses pnpm (`pnpm --dir frontend install --frozen-lockfile`).

## Pierce (native C++/CUDA)

- The setup script copies `Pierce/pierce/*/build/bin` from the main checkout when the submodule commit matches. After changing Pierce sources, rebuild in this worktree: `. .\.worktree-env.ps1; .\Pierce\build_windows.ps1 -Environment $env:PIERCE_CONDA_ENV`. C++ compilation goes through sccache, so a fresh worktree reuses the main checkout's objects.
- `Pierce` is a submodule with its own clone per worktree. Commits made there must be pushed (or fetched into the main checkout's `Pierce`) before other checkouts see them.

## Data and GPU

- Worktrees set `PIERCE_DEMO_DIR` to the main checkout's `.demo`, so all checkouts share the prepared inputs (about 10 GB). Build `.demo` paths with `backend.paths.demo_dir()`, never `ROOT / ".demo"`. Do not delete or regenerate prepared data unless asked; `python -m backend.prepare` reuses matching preparations. Worker logs (`.demo/runs`) and verification output stay in the checkout.
- There is one GPU. Run GPU work (loading workloads, `backend.verify_gpu`, experiments, benchmarks) only when asked, and never while another checkout is running GPU work: they share GPU memory and distort each other's timings. Unit tests do not need the GPU.

## WSL

- The scale experiment's baselines (Face, TOUCH, TDBase) run in the WSL distro `Ubuntu-24.04`. All distros share one VM (24 GB, set in `%USERPROFILE%\.wslconfig`), and other chats and projects use it at the same time.
- Never run `wsl --shutdown` or `wsl --terminate`: it kills every other chat's work in WSL. If WSL stops responding, tell the user instead.
- `backend/scale_wsl.py` holds the lock `/run/lock/benchmark.lock` around every build and measurement, so checkouts queue instead of sharing the CPU during a measurement. Run WSL baselines only through it, and treat them like GPU work: only when asked. A run that waits prints who holds the lock.
- Keep WSL builds at 8 parallel jobs or fewer (`BUILD_JOBS` in `scale_wsl.py`): a full-width C++/CUDA build fills the VM's memory. Face and TOUCH build into a folder per checkout under `~/pierce-scale/builds`; the staged inputs and TDBase (`/root/tdbase-wsl`) are shared.
