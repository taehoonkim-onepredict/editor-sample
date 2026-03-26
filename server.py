import os
import shutil
from concurrent.futures import ProcessPoolExecutor
from contextlib import asynccontextmanager
from functools import partial

import jedi
from fastapi import FastAPI, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
WORKSPACES_DIR = os.path.join(BASE_DIR, "workspaces")
VENV_PATH = os.path.join(BASE_DIR, ".venv")
MAX_WORKERS = min(os.cpu_count() or 4, 8)


# ── Workspace path resolution ────────────────────────────────────

def _workspace_path(client_id: str) -> str:
    """클라이언트별 workspace 디렉토리 경로."""
    return os.path.join(WORKSPACES_DIR, client_id)


def _ensure_workspace(client_id: str) -> str:
    """workspace 디렉토리가 없으면 생성."""
    ws = _workspace_path(client_id)
    os.makedirs(ws, exist_ok=True)
    return ws


# ── Worker functions (각 프로세스에서 실행) ────────────────────────
# Jedi Project의 path를 클라이언트 workspace로 설정하여
# 해당 디렉토리의 .py 파일을 import 대상으로 인식하게 합니다.

_project_cache: dict[str, jedi.Project] = {}


def _get_project(client_id: str) -> jedi.Project:
    if client_id not in _project_cache:
        ws = _workspace_path(client_id)
        os.makedirs(ws, exist_ok=True)
        _project_cache[client_id] = jedi.Project(
            path=ws,                     # workspace의 .py를 모듈로 인식
            environment_path=VENV_PATH,  # pip 패키지는 공용 .venv 사용
            added_sys_path=[ws],         # sys.path에도 추가
        )
    return _project_cache[client_id]


def _invalidate_project(client_id: str):
    """모듈 추가/삭제 후 Jedi 캐시 무효화."""
    _project_cache.pop(client_id, None)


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


def _list_modules(client_id: str):
    """클라이언트 workspace의 .py 모듈 목록을 반환."""
    ws = _workspace_path(client_id)
    if not os.path.isdir(ws):
        return []
    modules = []
    for name in sorted(os.listdir(ws)):
        filepath = os.path.join(ws, name)
        if name.endswith(".py") and os.path.isfile(filepath):
            stat = os.stat(filepath)
            modules.append({
                "name": name,
                "module_name": name[:-3],  # .py 제거
                "size": stat.st_size,
            })
        elif os.path.isdir(filepath):
            init_file = os.path.join(filepath, "__init__.py")
            if os.path.isfile(init_file):
                py_count = sum(
                    1 for f in os.listdir(filepath) if f.endswith(".py")
                )
                modules.append({
                    "name": name,
                    "module_name": name,
                    "size": -1,  # 패키지(디렉토리)
                    "is_package": True,
                    "file_count": py_count,
                })
    return modules


def _list_venv_packages():
    """공용 .venv에 설치된 pip 패키지 목록."""
    import importlib.metadata

    # Jedi가 사용하는 환경의 패키지 조회
    # 시스템/인프라 패키지는 제외
    SYSTEM_PKGS = {
        "pip", "setuptools", "wheel", "jedi", "parso",
        "fastapi", "uvicorn", "starlette", "pydantic",
        "pydantic-core", "annotated-types", "typing-extensions",
        "typing-inspection", "annotated-doc", "anyio", "click",
        "h11", "httptools", "idna", "sniffio", "uvloop",
        "watchfiles", "websockets", "python-dotenv", "pyyaml",
        "python-multipart", "multipart",
        "pydantic_core", "typing_extensions", "typing_inspection",
        "blinker", "itsdangerous", "jinja2", "markupsafe", "werkzeug",
        "six", "python-dateutil", "pytz", "tzdata",
        "certifi", "charset-normalizer", "urllib3",
    }
    packages = []
    for dist in importlib.metadata.distributions():
        name = dist.metadata["Name"]
        if name.lower() in SYSTEM_PKGS:
            continue
        packages.append({
            "name": name,
            "version": dist.version,
            "source": "venv",
        })
    return sorted(packages, key=lambda p: p["name"].lower())


# ── FastAPI app ──────────────────────────────────────────────────

pool: ProcessPoolExecutor


@asynccontextmanager
async def lifespan(app: FastAPI):
    global pool
    pool = ProcessPoolExecutor(max_workers=MAX_WORKERS)
    os.makedirs(WORKSPACES_DIR, exist_ok=True)
    print(f"Base: {BASE_DIR}")
    print(f"Workspaces: {WORKSPACES_DIR}")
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
    client_id: str = "default"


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


# ── Module management endpoints ──────────────────────────────────

@app.get("/api/modules/{client_id}")
async def list_modules(client_id: str):
    """클라이언트 workspace의 .py 모듈 + 공용 .venv 패키지 목록."""
    uploaded = await _run(_list_modules, client_id)
    venv_pkgs = await _run(_list_venv_packages)
    return {"uploaded": uploaded, "venv_packages": venv_pkgs}


@app.post("/api/modules/{client_id}/upload")
async def upload_module(client_id: str, file: UploadFile):
    """클라이언트 workspace에 .py 파일 업로드."""
    if not file.filename or not file.filename.endswith(".py"):
        return {"success": False, "error": "Only .py files are allowed"}

    ws = _ensure_workspace(client_id)
    filepath = os.path.join(ws, file.filename)

    content = await file.read()
    with open(filepath, "wb") as f:
        f.write(content)

    _invalidate_project(client_id)

    return {
        "success": True,
        "name": file.filename,
        "module_name": file.filename[:-3],
        "size": len(content),
    }


@app.post("/api/modules/{client_id}/upload-package")
async def upload_package(client_id: str, files: list[UploadFile]):
    """클라이언트 workspace에 디렉토리 모듈(패키지) 업로드.

    파일 경로에 '/'가 포함된 경우 서브디렉토리로 생성됩니다.
    예: mypackage/__init__.py, mypackage/utils.py
    """
    ws = _ensure_workspace(client_id)
    uploaded = []

    for file in files:
        if not file.filename:
            continue
        # 경로 정리 (보안: 상위 디렉토리 접근 방지)
        safe_path = os.path.normpath(file.filename).lstrip("/")
        if ".." in safe_path:
            continue

        filepath = os.path.join(ws, safe_path)
        os.makedirs(os.path.dirname(filepath), exist_ok=True)

        content = await file.read()
        with open(filepath, "wb") as f:
            f.write(content)
        uploaded.append(safe_path)

    _invalidate_project(client_id)

    return {"success": True, "uploaded": uploaded}


@app.delete("/api/modules/{client_id}/{module_name}")
async def delete_module(client_id: str, module_name: str):
    """클라이언트 workspace에서 모듈 삭제."""
    ws = _workspace_path(client_id)

    # .py 파일인 경우
    py_path = os.path.join(ws, f"{module_name}.py")
    if os.path.isfile(py_path):
        os.remove(py_path)
        _invalidate_project(client_id)
        return {"success": True, "deleted": f"{module_name}.py"}

    # 디렉토리 패키지인 경우
    dir_path = os.path.join(ws, module_name)
    if os.path.isdir(dir_path):
        shutil.rmtree(dir_path)
        _invalidate_project(client_id)
        return {"success": True, "deleted": module_name}

    return {"success": False, "error": "Module not found"}


@app.get("/api/modules/{client_id}/{module_name}/source")
async def read_module_source(client_id: str, module_name: str):
    """모듈 소스코드 읽기."""
    ws = _workspace_path(client_id)

    # .py 파일
    py_path = os.path.join(ws, f"{module_name}.py")
    if os.path.isfile(py_path):
        with open(py_path) as f:
            return PlainTextResponse(f.read())

    return PlainTextResponse("Not found", status_code=404)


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
