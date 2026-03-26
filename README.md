# Python Editor with Jedi Autocompletion

`.venv`에 설치된 Python 패키지의 자동완성, 호버, 정의로 이동 등을 지원하는 웹 에디터.

## Architecture

```
┌─────────────────────┐         HTTP (JSON)         ┌──────────────────────┐
│                     │  POST /api/complete          │                      │
│   Frontend          │  POST /api/hover             │   Backend            │
│   (Monaco Editor)   │  POST /api/definition        │   (FastAPI + Jedi)   │
│                     │  POST /api/signature         │                      │
│   Next.js :3000     │  POST /api/diagnostics       │   Port: 8000         │
│                     │ ──────────────────────────▶  │                      │
│                     │ ◀──────────────────────────  │          ┌─────────┐ │
│                     │         JSON Response         │          │  .venv  │ │
└─────────────────────┘                              │          │ numpy   │ │
                                                     │          │ requests│ │
                                                     │          │ pandas  │ │
                                                     │          └─────────┘ │
                                                     └──────────────────────┘
```

- LSP 프로토콜, WebSocket 사용하지 않음
- 순수 HTTP POST로 통신, 서버는 완전히 **stateless**
- 매 요청마다 에디터의 **전체 소스코드**를 보내고, Jedi가 처음부터 파싱하여 응답

---

## Project Structure

```
editor/
├── server.py          # FastAPI + Jedi (ProcessPoolExecutor)
├── .venv/             # 기본 가상환경 (default client)
├── venvs/             # 클라이언트별 가상환경
│   ├── user-A/        #   client_id="user-A"
│   └── user-B/        #   client_id="user-B"
├── main.py            # 샘플 Python 파일
├── frontend/          # Next.js React 프론트엔드
│   └── app/
│       ├── page.tsx
│       └── components/
│           ├── PythonEditor.tsx  # Monaco Editor + Jedi 연동
│           └── LibraryCell.tsx   # 패키지 관리 UI
├── public/            # 순수 HTML 버전 (standalone)
│   └── index.html
└── README.md
```

---

## Quick Start

```bash
# 1. 가상환경 생성 및 의존성 설치
python3 -m venv .venv
.venv/bin/pip install jedi fastapi 'uvicorn[standard]'

# 2. 분석할 패키지 설치
.venv/bin/pip install numpy requests pandas

# 3. 백엔드 서버 실행
.venv/bin/python server.py
# → http://localhost:8000

# 4. Next.js 프론트엔드 실행 (별도 터미널)
cd frontend && npm install && npm run dev
# → http://localhost:3000
```

---

## Frontend Integration Guide (프론트엔드 개발자용)

### 동작 원리

이 에디터는 **WebSocket을 사용하지 않습니다.** 모든 코드 분석은 일반 HTTP POST 요청으로 동작합니다.

```
사용자가 "np." 입력
    ↓
Monaco Editor가 '.' 감지 → provideCompletionItems() 자동 호출
    ↓
fetch('POST /api/complete', { source: "전체 소스코드", line: 2, column: 3 })
    ↓
서버(Jedi)가 소스코드를 파싱하여 완성 목록 반환
    ↓
Monaco Editor가 자동완성 팝업 표시
```

서버는 **상태를 유지하지 않습니다.** 매 요청마다 에디터의 전체 소스코드를 보내므로, 세션 관리나 초기화 과정이 필요 없습니다.

### 설치

```bash
npm install @monaco-editor/react
```

### 공통 요청 형식

모든 코드 분석 API는 동일한 Request Body를 사용합니다:

```typescript
interface CodeRequest {
  source: string;      // 에디터의 전체 소스코드 (model.getValue())
  line: number;        // 커서 줄 번호 (1-based)
  column: number;      // 커서 열 번호 (0-based) ← 주의!
  path?: string;       // 파일 경로 (기본값: "main.py")
  client_id?: string;  // 클라이언트 식별자 (기본값: "default")
}
```

`client_id`를 통해 클라이언트별로 독립된 `.venv`를 사용합니다:
- `"default"` → `/.venv` (기본 가상환경)
- `"user-A"` → `/venvs/user-A/` (클라이언트 전용 가상환경)

### 좌표 변환 (중요)

Monaco Editor와 Jedi의 좌표 체계가 다릅니다:

| | line | column |
|---|---|---|
| **Monaco** | 1-based | **1-based** |
| **Jedi (서버)** | 1-based | **0-based** |

따라서 **column만 -1 변환**이 필요합니다:

```typescript
// Monaco position → 서버 요청으로 변환
{
  source: model.getValue(),
  line: position.lineNumber,       // 그대로
  column: position.column - 1,     // -1 변환
}
```

### API 호출 헬퍼

```typescript
const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

async function jediRequest<T>(
  endpoint: string,
  source: string,
  line: number,      // Monaco의 lineNumber (1-based)
  column: number,    // 이미 0-based로 변환된 값
  path = "main.py"
): Promise<T> {
  const res = await fetch(`${API}${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source, line, column, path }),
  });
  return res.json();
}
```

### API별 연동 방법

#### 1. 자동완성 (`POST /api/complete`)

**트리거:** 사용자가 `.` 입력 시 Monaco가 자동 호출

```typescript
monaco.languages.registerCompletionItemProvider("python", {
  triggerCharacters: ["."],
  provideCompletionItems: async (model, position) => {
    const items = await jediRequest<JediCompletion[]>(
      "/api/complete",
      model.getValue(),
      position.lineNumber,
      position.column - 1   // ← column 변환
    );
    const word = model.getWordUntilPosition(position);
    const range = new monaco.Range(
      position.lineNumber, word.startColumn,
      position.lineNumber, word.endColumn,
    );
    return {
      suggestions: items.map(item => ({
        label: item.name,
        kind: kindMap[item.type],
        insertText: item.name,
        range,
        detail: item.description,
      })),
    };
  },
});
```

**요청 예시:**
```json
{ "source": "import numpy as np\nnp.", "line": 2, "column": 3 }
```

**응답:**
```json
[
  { "name": "array", "type": "function", "description": "def array", "module_name": "numpy" },
  { "name": "zeros", "type": "function", "description": "def zeros", "module_name": "numpy" }
]
```

**응답의 `type` 필드 → Monaco `CompletionItemKind` 매핑:**

```typescript
const kindMap: Record<string, languages.CompletionItemKind> = {
  module:    monaco.languages.CompletionItemKind.Module,
  class:     monaco.languages.CompletionItemKind.Class,
  function:  monaco.languages.CompletionItemKind.Function,
  instance:  monaco.languages.CompletionItemKind.Variable,
  param:     monaco.languages.CompletionItemKind.Variable,
  keyword:   monaco.languages.CompletionItemKind.Keyword,
  property:  monaco.languages.CompletionItemKind.Property,
  statement: monaco.languages.CompletionItemKind.Variable,
  path:      monaco.languages.CompletionItemKind.File,
};
```

#### 2. 호버 (`POST /api/hover`)

**트리거:** 마우스를 심볼 위에 올리면 Monaco가 자동 호출

```typescript
monaco.languages.registerHoverProvider("python", {
  provideHover: async (model, position) => {
    const info = await jediRequest<JediHover | null>(
      "/api/hover",
      model.getValue(),
      position.lineNumber,
      position.column - 1
    );
    if (!info) return null;
    const parts: string[] = [];
    if (info.description) parts.push("```python\n" + info.description + "\n```");
    if (info.docstring) parts.push(info.docstring);
    return { contents: [{ value: parts.join("\n\n---\n\n") }] };
  },
});
```

**응답:**
```json
{
  "name": "join",
  "type": "function",
  "module_name": "posixpath",
  "description": "def join",
  "docstring": "Join two or more pathname components...",
  "signatures": ["join(a: StrPath, *paths: StrPath) -> str"]
}
```

#### 3. 함수 시그니처 (`POST /api/signature`)

**트리거:** `(` 또는 `,` 입력 시 Monaco가 자동 호출

```typescript
monaco.languages.registerSignatureHelpProvider("python", {
  signatureHelpTriggerCharacters: ["(", ","],
  provideSignatureHelp: async (model, position) => {
    const sigs = await jediRequest<JediSignature[]>(
      "/api/signature",
      model.getValue(),
      position.lineNumber,
      position.column - 1
    );
    if (!sigs?.length) return null;
    return {
      value: {
        signatures: sigs.map(s => ({
          label: s.label,
          parameters: s.params.map(p => ({ label: p.name, documentation: p.description })),
        })),
        activeSignature: 0,
        activeParameter: sigs[0].index ?? 0,
      },
      dispose: () => {},
    };
  },
});
```

**응답:**
```json
[
  {
    "name": "join",
    "label": "join(a: StrPath, *paths: StrPath) -> str",
    "index": 0,
    "params": [
      { "name": "a", "description": "param a" },
      { "name": "*paths", "description": "param *paths" }
    ]
  }
]
```

`index`는 현재 커서가 위치한 파라미터의 인덱스입니다 (0부터 시작).

#### 4. 정의로 이동 (`POST /api/definition`)

**트리거:** Ctrl+Click 또는 F12 시 Monaco가 자동 호출

이 API는 두 단계로 동작합니다:
1. 서버에서 정의 위치(파일 경로 + 줄/열)를 받음
2. 해당 파일이 `.venv` 내부에 있으면, `GET /api/read-file`로 파일 내용을 가져와 읽기 전용 모델로 생성

```typescript
monaco.languages.registerDefinitionProvider("python", {
  provideDefinition: async (model, position) => {
    const defs = await jediRequest<JediDefinition[]>(
      "/api/definition",
      model.getValue(),
      position.lineNumber,
      position.column - 1
    );
    if (!defs?.length) return null;
    const results = [];
    for (const d of defs) {
      if (!d.module_path || !d.line) continue;
      const uri = "file://" + d.module_path;
      // 아직 로드하지 않은 파일이면 서버에서 가져와 모델 생성
      if (!monaco.editor.getModel(monaco.Uri.parse(uri))) {
        const res = await fetch(`${API}/api/read-file?path=${encodeURIComponent(d.module_path)}`);
        if (!res.ok) continue;
        const content = await res.text();
        monaco.editor.createModel(content, "python", monaco.Uri.parse(uri));
      }
      results.push({
        uri: monaco.Uri.parse(uri),
        range: new monaco.Range(d.line, d.column + 1, d.line, d.column + 1),
      });
    }
    return results;
  },
});
```

**응답:**
```json
[
  {
    "module_path": "/app/.venv/lib/python3.12/site-packages/numpy/__init__.py",
    "line": 1,
    "column": 0,
    "name": "numpy",
    "type": "module",
    "description": "module numpy"
  }
]
```

#### 5. 문법 오류 (`POST /api/diagnostics`)

**트리거:** 프론트엔드에서 코드 변경 후 500ms 디바운스로 호출 (Monaco 자동 트리거 아님)

```typescript
editor.onDidChangeModelContent(() => {
  clearTimeout(diagTimer);
  diagTimer = setTimeout(async () => {
    const errors = await jediRequest<JediDiagnostic[]>(
      "/api/diagnostics",
      model.getValue(),
      1, 0    // line/column은 diagnostics에서 사용하지 않으나 필수값
    );
    const markers = errors.map(e => ({
      severity: monaco.MarkerSeverity.Error,
      startLineNumber: e.line,
      startColumn: e.column,
      endLineNumber: e.end_line || e.line,
      endColumn: e.end_column || e.column + 1,
      message: e.message,
      source: "jedi",
    }));
    monaco.editor.setModelMarkers(model, "jedi", markers);
  }, 500);
});
```

**응답:**
```json
[
  {
    "line": 3,
    "column": 5,
    "end_line": 3,
    "end_column": 10,
    "message": "SyntaxError: invalid syntax"
  }
]
```

### TypeScript Interface 정의

```typescript
interface JediCompletion {
  name: string;        // 완성 항목 이름
  type: string;        // module | class | function | instance | param | keyword | property | statement
  description: string; // 시그니처 요약 (예: "def array")
  module_name: string; // 소속 모듈 (예: "numpy")
}

interface JediHover {
  name: string;
  type: string;
  module_name: string;
  description: string;
  docstring: string;       // 함수/클래스 docstring
  signatures: string[];    // 함수 시그니처 목록
}

interface JediDefinition {
  module_path: string | null;  // 파일 절대 경로 (.venv 내부 포함)
  line: number;
  column: number;
  name: string;
  type: string;
  description: string;
}

interface JediSignature {
  name: string;
  label: string;   // 전체 시그니처 문자열
  index: number;    // 현재 활성 파라미터 인덱스
  params: { name: string; description: string }[];
}

interface JediDiagnostic {
  line: number;
  column: number;
  end_line: number;
  end_column: number;
  message: string;
}
```

### 요청 타이밍 요약

| 사용자 행동 | Monaco 트리거 | API 엔드포인트 | 프론트엔드 수동 호출 |
|---|---|---|---|
| `.` 입력 | `triggerCharacters` | `POST /api/complete` | 아니오 (자동) |
| 마우스 오버 | hover 이벤트 | `POST /api/hover` | 아니오 (자동) |
| `(` 입력 | `signatureHelpTriggerCharacters` | `POST /api/signature` | 아니오 (자동) |
| Ctrl+Click | go-to-definition | `POST /api/definition` | 아니오 (자동) |
| 코드 수정 | `onDidChangeModelContent` | `POST /api/diagnostics` | **예 (500ms 디바운스)** |

Diagnostics만 프론트엔드에서 직접 타이머를 걸어 호출합니다. 나머지는 Monaco Provider를 등록하면 Monaco가 적절한 시점에 자동으로 호출합니다.

### Library Cell (패키지 관리 UI)

`LibraryCell` 컴포넌트는 에디터 소스코드를 실시간 파싱하여 패키지를 3가지로 분류합니다:

```
┌─────────────────────────────────────────────────────────┐
│ INSTALLED & IMPORTED LIBRARIES                          │
│ [✓ numpy] [✓ pandas]    ← 설치됨 + 소스에서 import 중   │
│ [○ flask]               ← 설치됨 + import 안 됨 (회색)  │
│                                                         │
│ AVAILABLE EXTENSIONS                                    │
│ [+ requests] [+ scipy] [+ sqlalchemy] [+]  ← 미설치    │
└─────────────────────────────────────────────────────────┘
```

| 상태 | 표시 | 조건 |
|---|---|---|
| `✓ numpy` (초록) | Imported | 설치됨 + 소스에 `import numpy` 존재 |
| `○ flask` (회색) | Installed | 설치됨 + 소스에 import 없음 |
| `+ scipy` | Available | 미설치 |

**import 파싱 지원 패턴:**
```python
import numpy                   # → numpy
import numpy as np             # → numpy
from numpy import array        # → numpy
from numpy.linalg import norm  # → numpy
import os, sys, json           # → os, sys, json
```

**사용법:**
```tsx
<LibraryCell
  clientId="user-A"           // 클라이언트별 venv 격리
  editorSource={editorSource} // 에디터 소스코드 (실시간 갱신)
/>
```

에디터에서 `import numpy` 줄을 추가/삭제하면 500ms 후 Library Cell이 자동 갱신됩니다.

### Next.js 주의사항

- Monaco Editor는 SSR 불가 → `dynamic(() => import(...), { ssr: false })` 필수
- `page.tsx`에서 `"use client"` 필수 (`ssr: false`는 Client Component에서만 허용)
- `NEXT_PUBLIC_API_URL` 환경변수로 백엔드 주소 설정 가능
- 클라이언트 식별: URL 파라미터 `?client_id=user-A`로 전달

---

## Backend Guide (FastAPI 개발자용)

### Jedi 설정

```python
import jedi

project = jedi.Project(
    path="/app",                    # 프로젝트 루트
    environment_path="/app/.venv"   # 가상환경 경로
)

# 요청마다 Script 인스턴스 생성 (스레드 세이프하지 않음)
script = jedi.Script(source_code, path="main.py", project=project)
completions = script.complete(line, column)  # line: 1-based, column: 0-based
```

### 동시성 처리

Jedi는 스레드 세이프하지 않으므로 `ProcessPoolExecutor`로 별도 프로세스에서 실행합니다:

```python
pool = ProcessPoolExecutor(max_workers=min(os.cpu_count(), 8))

async def _run(fn, *args):
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(pool, partial(fn, *args))
```

### 클라이언트별 venv 격리

```python
# client_id에 따라 venv 경로가 결정됩니다
def _venv_path(client_id: str) -> str:
    if client_id == "default":
        return DEFAULT_VENV       # /.venv
    return os.path.join(VENVS_DIR, client_id)  # /venvs/{client_id}
```

- `client_id="default"` → `/.venv` 사용
- `client_id="user-A"` → `/venvs/user-A/` (없으면 자동 생성)
- `.venv`에 패키지를 추가/삭제하면 **서버 재시작 없이 즉시 반영**됩니다

### Package Management API

| 엔드포인트 | 메서드 | 설명 |
|---|---|---|
| `/api/packages/{client_id}` | GET | 설치된 패키지 목록 |
| `/api/packages/install` | POST | 패키지 설치 (venv 자동 생성) |
| `/api/packages/uninstall` | POST | 패키지 제거 |

```bash
# 패키지 목록
curl http://localhost:8000/api/packages/user-A

# 패키지 설치 (venv 없으면 자동 생성)
curl -X POST http://localhost:8000/api/packages/install \
  -H "Content-Type: application/json" \
  -d '{"client_id": "user-A", "package": "pandas"}'

# 패키지 제거
curl -X POST http://localhost:8000/api/packages/uninstall \
  -H "Content-Type: application/json" \
  -d '{"client_id": "user-A", "package": "pandas"}'
```

### K8s 배포

서버는 완전히 stateless (순수 HTTP POST, WebSocket 없음)이므로 replica로 스케일링 가능합니다.
클라이언트별 venv는 PVC(공유 볼륨)에 저장하면 어떤 Pod에서든 접근 가능합니다.

---

## Features

| 기능 | 트리거 | 설명 |
|------|--------|------|
| Autocompletion | `.` 입력 | `.venv` 패키지의 멤버 자동완성 |
| Hover | 마우스 오버 | 타입 정보 + docstring 표시 |
| Go-to-definition | `Ctrl+Click` / `F12` | `.venv` 소스코드로 이동 (읽기 전용) |
| Signature Help | `(` 입력 | 함수 파라미터 힌트 |
| Diagnostics | 자동 (입력 후 500ms) | Python 구문 오류 표시 |
| Navigation | `Alt+←/→` | 파일 간 뒤로/앞으로 이동 |
| Library Cell | 실시간 | 설치/import 상태에 따라 패키지 분류 표시 |
| Package Install | `+` 클릭 | 클라이언트별 venv에 패키지 설치 |
| Package Uninstall | `✓` / `○` 클릭 | 패키지 제거 |
