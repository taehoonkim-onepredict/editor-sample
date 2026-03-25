import os
from concurrent.futures import ProcessPoolExecutor
from contextlib import asynccontextmanager
from functools import partial

import jedi
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
VENV_PATH = os.path.join(BASE_DIR, ".venv")
MAX_WORKERS = min(os.cpu_count() or 4, 8)


# ── Worker functions (각 프로세스에서 실행) ──────────────────────
# ProcessPoolExecutor의 각 워커는 독립된 프로세스이므로
# jedi.Project와 jedi.Script를 워커 내부에서 생성해야 합니다.

_worker_project = None


def _get_project():
    global _worker_project
    if _worker_project is None:
        _worker_project = jedi.Project(path=BASE_DIR, environment_path=VENV_PATH)
    return _worker_project


def _complete(source: str, line: int, column: int, path: str):
    script = jedi.Script(source, path=path, project=_get_project())
    return [
        {
            "name": c.name,
            "type": c.type,
            "description": c.description,
            "module_name": c.module_name,
        }
        for c in script.complete(line, column)
    ]


def _hover(source: str, line: int, column: int, path: str):
    script = jedi.Script(source, path=path, project=_get_project())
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


def _definition(source: str, line: int, column: int, path: str):
    script = jedi.Script(source, path=path, project=_get_project())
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


def _signature(source: str, line: int, column: int, path: str):
    script = jedi.Script(source, path=path, project=_get_project())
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


def _diagnostics(source: str, path: str):
    script = jedi.Script(source, path=path, project=_get_project())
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


# ── FastAPI app ──────────────────────────────────────────────────

pool: ProcessPoolExecutor


@asynccontextmanager
async def lifespan(app: FastAPI):
    global pool
    pool = ProcessPoolExecutor(max_workers=MAX_WORKERS)
    print(f"Base: {BASE_DIR}")
    print(f"Venv: {VENV_PATH}")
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


async def _run(fn, *args):
    """Run a blocking Jedi function in the process pool."""
    import asyncio

    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(pool, partial(fn, *args))


@app.post("/api/complete")
async def complete(req: CodeRequest):
    return await _run(_complete, req.source, req.line, req.column, req.path)


@app.post("/api/hover")
async def hover(req: CodeRequest):
    return await _run(_hover, req.source, req.line, req.column, req.path)


@app.post("/api/definition")
async def definition(req: CodeRequest):
    return await _run(_definition, req.source, req.line, req.column, req.path)


@app.post("/api/signature")
async def signature(req: CodeRequest):
    return await _run(_signature, req.source, req.line, req.column, req.path)


@app.post("/api/diagnostics")
async def diagnostics(req: CodeRequest):
    return await _run(_diagnostics, req.source, req.path)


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
