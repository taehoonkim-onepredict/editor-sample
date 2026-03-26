import json
import os
import subprocess
import sys
from concurrent.futures import ProcessPoolExecutor
from contextlib import asynccontextmanager
from functools import partial

import jedi
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
VENVS_DIR = os.path.join(BASE_DIR, "venvs")
DEFAULT_VENV = os.path.join(BASE_DIR, ".venv")
MAX_WORKERS = min(os.cpu_count() or 4, 8)


# ── venv path resolution ─────────────────────────────────────────

def _venv_path(client_id: str) -> str:
    if client_id == "default":
        return DEFAULT_VENV
    return os.path.join(VENVS_DIR, client_id)


# ── Worker functions (각 프로세스에서 실행) ────────────────────────
# 클라이언트별 venv가 다르므로 client_id 기반으로 Project를 캐싱합니다.

_project_cache: dict[str, jedi.Project] = {}


def _get_project(client_id: str) -> jedi.Project:
    if client_id not in _project_cache:
        venv = _venv_path(client_id)
        _project_cache[client_id] = jedi.Project(
            path=BASE_DIR, environment_path=venv
        )
    return _project_cache[client_id]


def _complete(source: str, line: int, column: int, path: str, client_id: str):
    script = jedi.Script(source, path=path, project=_get_project(client_id))
    return [
        {
            "name": c.name,
            "type": c.type,
            "description": c.description,
            "module_name": c.module_name,
        }
        for c in script.complete(line, column)
    ]


def _hover(source: str, line: int, column: int, path: str, client_id: str):
    script = jedi.Script(source, path=path, project=_get_project(client_id))
    names = script.help(line, column)
    if not names:
        return None
    n = names[0]
    sigs = script.get_signatures(line, column)
    return {
        "name": n.name,
        "type": n.type,
        "module_name": n.module_name,
        "description": n.description,
        "docstring": n.docstring(raw=False),
        "signatures": [s.to_string() for s in sigs],
    }


def _definition(source: str, line: int, column: int, path: str, client_id: str):
    script = jedi.Script(source, path=path, project=_get_project(client_id))
    return [
        {
            "module_path": str(d.module_path) if d.module_path else None,
            "line": d.line,
            "column": d.column,
            "name": d.name,
            "type": d.type,
            "description": d.description,
        }
        for d in script.goto(line, column)
    ]


def _signature(source: str, line: int, column: int, path: str, client_id: str):
    script = jedi.Script(source, path=path, project=_get_project(client_id))
    return [
        {
            "name": s.name,
            "label": s.to_string(),
            "index": s.index,
            "params": [
                {"name": p.name, "description": p.description} for p in s.params
            ],
        }
        for s in script.get_signatures(line, column)
    ]


def _diagnostics(source: str, path: str, client_id: str):
    script = jedi.Script(source, path=path, project=_get_project(client_id))
    return [
        {
            "line": e.line,
            "column": e.column,
            "end_line": e.until_line,
            "end_column": e.until_column,
            "message": e.get_message(),
        }
        for e in script.get_syntax_errors()
    ]


def _list_packages(client_id: str):
    venv = _venv_path(client_id)
    pip = os.path.join(venv, "bin", "pip")
    if not os.path.isfile(pip):
        return []
    result = subprocess.run(
        [pip, "list", "--format=json"],
        capture_output=True, text=True, timeout=30,
    )
    if result.returncode != 0:
        return []
    return json.loads(result.stdout)


def _install_package(client_id: str, package: str):
    venv = _venv_path(client_id)
    pip = os.path.join(venv, "bin", "pip")

    # venv가 없으면 생성
    if not os.path.isdir(venv):
        os.makedirs(os.path.dirname(venv), exist_ok=True)
        subprocess.run(
            [sys.executable, "-m", "venv", venv],
            check=True, timeout=60,
        )
        # 새 venv에 jedi 설치 (코드 분석에 필요)
        subprocess.run(
            [pip, "install", "-q", "jedi"],
            check=True, timeout=120,
        )

    result = subprocess.run(
        [pip, "install", package],
        capture_output=True, text=True, timeout=120,
    )

    # 설치 후 프로젝트 캐시 무효화
    _project_cache.pop(client_id, None)

    return {
        "success": result.returncode == 0,
        "output": result.stdout,
        "error": result.stderr if result.returncode != 0 else None,
    }


def _uninstall_package(client_id: str, package: str):
    venv = _venv_path(client_id)
    pip = os.path.join(venv, "bin", "pip")
    if not os.path.isfile(pip):
        return {"success": False, "error": "venv not found"}

    result = subprocess.run(
        [pip, "uninstall", "-y", package],
        capture_output=True, text=True, timeout=60,
    )

    _project_cache.pop(client_id, None)

    return {
        "success": result.returncode == 0,
        "output": result.stdout,
        "error": result.stderr if result.returncode != 0 else None,
    }


# ── FastAPI app ──────────────────────────────────────────────────

pool: ProcessPoolExecutor


@asynccontextmanager
async def lifespan(app: FastAPI):
    global pool
    pool = ProcessPoolExecutor(max_workers=MAX_WORKERS)
    os.makedirs(VENVS_DIR, exist_ok=True)
    print(f"Base: {BASE_DIR}")
    print(f"Venvs: {VENVS_DIR}")
    print(f"Default venv: {DEFAULT_VENV}")
    print(f"Workers: {MAX_WORKERS}")
    yield
    pool.shutdown(wait=False)


app = FastAPI(lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


class CodeRequest(BaseModel):
    source: str
    line: int
    column: int
    path: str = "main.py"
    client_id: str = "default"


class PackageRequest(BaseModel):
    client_id: str
    package: str


async def _run(fn, *args):
    """Run a blocking function in the process pool."""
    import asyncio

    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(pool, partial(fn, *args))


# ── Code analysis endpoints ──────────────────────────────────────

@app.post("/api/complete")
async def complete(req: CodeRequest):
    return await _run(
        _complete, req.source, req.line, req.column, req.path, req.client_id
    )


@app.post("/api/hover")
async def hover(req: CodeRequest):
    return await _run(
        _hover, req.source, req.line, req.column, req.path, req.client_id
    )


@app.post("/api/definition")
async def definition(req: CodeRequest):
    return await _run(
        _definition, req.source, req.line, req.column, req.path, req.client_id
    )


@app.post("/api/signature")
async def signature(req: CodeRequest):
    return await _run(
        _signature, req.source, req.line, req.column, req.path, req.client_id
    )


@app.post("/api/diagnostics")
async def diagnostics(req: CodeRequest):
    return await _run(_diagnostics, req.source, req.path, req.client_id)


# ── Package management endpoints ─────────────────────────────────

@app.get("/api/packages/{client_id}")
async def list_packages(client_id: str):
    return await _run(_list_packages, client_id)


@app.post("/api/packages/install")
async def install_package(req: PackageRequest):
    return await _run(_install_package, req.client_id, req.package)


@app.post("/api/packages/uninstall")
async def uninstall_package(req: PackageRequest):
    return await _run(_uninstall_package, req.client_id, req.package)


# ── File endpoints ───────────────────────────────────────────────

@app.get("/api/files/{filename}")
async def read_workspace_file(filename: str):
    filepath = os.path.join(BASE_DIR, filename)
    if not os.path.isfile(filepath):
        return PlainTextResponse("Not found", status_code=404)
    with open(filepath) as f:
        return PlainTextResponse(f.read())


@app.get("/api/read-file")
async def read_any_file(path: str):
    filepath = path.replace("file://", "") if path.startswith("file://") else path
    if not os.path.isfile(filepath):
        return PlainTextResponse("Not found", status_code=404)
    with open(filepath) as f:
        return PlainTextResponse(f.read())


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=8000)
