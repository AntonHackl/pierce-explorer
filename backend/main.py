from contextlib import asynccontextmanager
from typing import Literal
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict
from .runner import ROOT, DemoError, PierceRunner
from .ifc_api import router as ifc_router
from .demo_api import router as demo_router

runner = PierceRunner()


@asynccontextmanager
async def lifespan(app):
    yield
    runner.close()


class WorkloadRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    workloadId: Literal['small', 'large']


app = FastAPI(title='Pierce local demo', lifespan=lifespan)
app.include_router(ifc_router)
app.include_router(demo_router)
app.state.pierce_runner = runner
frontend = ROOT / "frontend" / "dist"
if (frontend / "assets").is_dir():
    app.mount("/assets", StaticFiles(directory=frontend / "assets"), name="frontend-assets")


@app.get("/", include_in_schema=False)
@app.get("/experiments/ifc", include_in_schema=False)
@app.get("/experiments/shared-bvh", include_in_schema=False)
@app.get("/experiments/memory", include_in_schema=False)
@app.get("/experiments/scale", include_in_schema=False)
def explorer_page():
    index = frontend / "index.html"
    if not index.is_file():
        raise HTTPException(503, "Build the frontend with pnpm build or start the Vite dev server.")
    return FileResponse(index, headers={"Cache-Control": "no-cache"})


def invoke(action):
    try:
        return action()
    except DemoError as error:
        detail = {'message': str(error), 'code': error.code, **(error.details or {})} if error.code else str(error)
        raise HTTPException(status_code=error.status_code, detail=detail) from error


@app.get('/api/health')
def health():
    return runner.health()


@app.get('/api/workloads')
def workloads():
    return runner.workloads()


@app.post('/api/load')
def load(body: WorkloadRequest):
    return invoke(lambda: runner.load(body.workloadId))


@app.post('/api/run')
def run(body: WorkloadRequest):
    return invoke(lambda: runner.run(body.workloadId))


@app.post('/api/unload')
def unload(body: WorkloadRequest):
    return invoke(lambda: runner.unload(body.workloadId))

class ExperimentRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    preset: Literal['live', 'large'] = 'live'


@app.post('/api/experiments/shared-bvh')
def shared_bvh(body: ExperimentRequest):
    from .experiments import run_experiment

    def perform():
        if not runner.lock.acquire(blocking=False):
            raise DemoError("Pierce is busy. Wait for the current operation to finish.", 409)
        try:
            return run_experiment(body.preset)
        finally:
            runner.lock.release()

    return invoke(perform)


class MemoryExperimentRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    workload: Literal['vessels', 'cubes'] = 'vessels'


@app.post('/api/experiments/memory')
def memory_experiment(body: MemoryExperimentRequest):
    from .memory_experiment import run_memory

    def perform():
        if not runner.lock.acquire(blocking=False):
            raise DemoError("Pierce is busy. Wait for the current operation to finish.", 409)
        try:
            return run_memory(body.workload)
        finally:
            runner.lock.release()

    return invoke(perform)


class ScaleExperimentRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    pointId: Literal['cubes-10k', 'cubes-50k', 'cubes-100k', 'cubes-200k',
                     'spheres-1', 'spheres-2', 'spheres-3', 'spheres-4']


@app.post('/api/experiments/scale')
def scale_experiment(body: ScaleExperimentRequest):
    from .scale_experiment import live

    def perform():
        if not runner.lock.acquire(blocking=False):
            raise DemoError("Pierce is busy. Wait for the current operation to finish.", 409)
        try:
            return live(body.pointId)
        finally:
            runner.lock.release()

    return invoke(perform)
