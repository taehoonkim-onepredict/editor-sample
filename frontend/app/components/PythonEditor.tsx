"use client";

import { useRef, useState, useCallback } from "react";
import Editor, { OnMount } from "@monaco-editor/react";
import type { editor, languages, IDisposable } from "monaco-editor";
import LibraryCell from "./LibraryCell";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
const CLIENT_ID = typeof window !== "undefined"
  ? new URLSearchParams(window.location.search).get("client_id") || "default"
  : "default";

// ── Jedi API helper ──────────────────────────────────────────

interface JediCompletion {
  name: string;
  type: string;
  description: string;
  module_name: string;
}

interface JediHover {
  name: string;
  type: string;
  module_name: string;
  description: string;
  docstring: string;
  signatures: string[];
}

interface JediDefinition {
  module_path: string | null;
  line: number;
  column: number;
  name: string;
  type: string;
  description: string;
}

interface JediSignature {
  name: string;
  label: string;
  index: number;
  params: { name: string; description: string }[];
}

async function jediRequest<T>(
  endpoint: string,
  source: string,
  line: number,
  column: number,
  path = "main.py"
): Promise<T> {
  const res = await fetch(`${API}${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source, line, column, path, client_id: CLIENT_ID }),
  });
  return res.json();
}

// ── Jedi type → Monaco CompletionItemKind ────────────────────

function getCompletionKind(
  type: string,
  monacoInstance: typeof import("monaco-editor")
): languages.CompletionItemKind {
  const map: Record<string, languages.CompletionItemKind> = {
    module: monacoInstance.languages.CompletionItemKind.Module,
    class: monacoInstance.languages.CompletionItemKind.Class,
    function: monacoInstance.languages.CompletionItemKind.Function,
    instance: monacoInstance.languages.CompletionItemKind.Variable,
    param: monacoInstance.languages.CompletionItemKind.Variable,
    keyword: monacoInstance.languages.CompletionItemKind.Keyword,
    property: monacoInstance.languages.CompletionItemKind.Property,
    statement: monacoInstance.languages.CompletionItemKind.Variable,
    path: monacoInstance.languages.CompletionItemKind.File,
  };
  return map[type] || monacoInstance.languages.CompletionItemKind.Text;
}

// ── Component ────────────────────────────────────────────────

export default function PythonEditor() {
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<typeof import("monaco-editor") | null>(null);
  const disposablesRef = useRef<IDisposable[]>([]);
  const diagTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [filename, setFilename] = useState("main.py");
  const [isReadOnly, setIsReadOnly] = useState(false);
  const [diagnosticText, setDiagnosticText] = useState("");
  const [editorSource, setEditorSource] = useState("");

  // Navigation history
  const [navHistory, setNavHistory] = useState<{ uri: string; line: number }[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);
  const mainDocUri = "file:///main.py";

  const findModel = useCallback(
    (uri: string) => {
      const monaco = monacoRef.current;
      if (!monaco) return null;
      return monaco.editor.getModels().find((m: any) => m._uri === uri) || null;
    },
    []
  );

  const switchTo = useCallback(
    (uri: string, line?: number) => {
      const ed = editorRef.current;
      const monaco = monacoRef.current;
      if (!ed || !monaco) return;
      const model = findModel(uri);
      if (!model) return;
      ed.setModel(model);
      const ro = uri !== mainDocUri;
      ed.updateOptions({ readOnly: ro });
      setIsReadOnly(ro);
      const parts = uri.split("/");
      setFilename(parts.slice(-2).join("/"));
      if (line) {
        ed.revealLineInCenter(line);
        ed.setPosition({ lineNumber: line, column: 1 });
      }
    },
    [findModel]
  );

  const goBack = useCallback(() => {
    if (historyIdx <= 0) return;
    const newIdx = historyIdx - 1;
    setHistoryIdx(newIdx);
    switchTo(navHistory[newIdx].uri, navHistory[newIdx].line);
  }, [historyIdx, navHistory, switchTo]);

  const goForward = useCallback(() => {
    if (historyIdx >= navHistory.length - 1) return;
    const newIdx = historyIdx + 1;
    setHistoryIdx(newIdx);
    switchTo(navHistory[newIdx].uri, navHistory[newIdx].line);
  }, [historyIdx, navHistory, switchTo]);

  // ── Diagnostics ──────────────────────────────────────────

  const runDiagnostics = useCallback(async () => {
    const ed = editorRef.current;
    const monaco = monacoRef.current;
    if (!ed || !monaco) return;
    const model = ed.getModel();
    if (!model || (model as any)._uri !== mainDocUri) return;
    try {
      const errors = await jediRequest<any[]>(
        "/api/diagnostics",
        model.getValue(),
        1,
        0
      );
      const markers = errors.map((e) => ({
        severity: monaco.MarkerSeverity.Error,
        startLineNumber: e.line,
        startColumn: e.column,
        endLineNumber: e.end_line || e.line,
        endColumn: e.end_column || e.column + 1,
        message: e.message,
        source: "jedi",
      }));
      monaco.editor.setModelMarkers(model, "jedi", markers);
      setDiagnosticText(markers.length ? `Errors: ${markers.length}` : "");
    } catch {
      /* ignore */
    }
  }, []);

  // ── Editor mount ─────────────────────────────────────────

  const handleMount: OnMount = async (ed, monaco) => {
    editorRef.current = ed;
    monacoRef.current = monaco;

    // Load initial file
    let initialContent = "";
    try {
      const res = await fetch(`${API}/api/files/main.py`);
      initialContent = await res.text();
    } catch {
      initialContent = "# Could not load file from server\nimport os\nos.";
    }
    ed.setValue(initialContent);
    (ed.getModel() as any)._uri = mainDocUri;
    setNavHistory([{ uri: mainDocUri, line: 1 }]);
    setHistoryIdx(0);

    // ── Completion provider ──────────────────────────────
    disposablesRef.current.push(
      monaco.languages.registerCompletionItemProvider("python", {
        triggerCharacters: [".", "/", '"', "'"],
        provideCompletionItems: async (model, position) => {
          try {
            const items = await jediRequest<JediCompletion[]>(
              "/api/complete",
              model.getValue(),
              position.lineNumber,
              position.column - 1
            );
            const word = model.getWordUntilPosition(position);
            const range = new monaco.Range(
              position.lineNumber,
              word.startColumn,
              position.lineNumber,
              word.endColumn
            );
            return {
              suggestions: items.map((item) => ({
                label: item.name,
                kind: getCompletionKind(item.type, monaco),
                insertText: item.name,
                range,
                detail: item.description,
                documentation: item.module_name
                  ? `from ${item.module_name}`
                  : undefined,
                sortText: item.name,
              })),
            };
          } catch {
            return { suggestions: [] };
          }
        },
      })
    );

    // ── Hover provider ───────────────────────────────────
    disposablesRef.current.push(
      monaco.languages.registerHoverProvider("python", {
        provideHover: async (model, position) => {
          try {
            const info = await jediRequest<JediHover | null>(
              "/api/hover",
              model.getValue(),
              position.lineNumber,
              position.column - 1
            );
            if (!info) return null;
            const parts: string[] = [];
            if (info.description)
              parts.push("```python\n" + info.description + "\n```");
            if (info.signatures?.length)
              parts.push("```python\n" + info.signatures[0] + "\n```");
            if (info.docstring) parts.push(info.docstring);
            if (!parts.length) return null;
            const word = model.getWordAtPosition(position);
            return {
              contents: [{ value: parts.join("\n\n---\n\n") }],
              range: word
                ? new monaco.Range(
                    position.lineNumber,
                    word.startColumn,
                    position.lineNumber,
                    word.endColumn
                  )
                : undefined,
            };
          } catch {
            return null;
          }
        },
      })
    );

    // ── Signature help provider ──────────────────────────
    disposablesRef.current.push(
      monaco.languages.registerSignatureHelpProvider("python", {
        signatureHelpTriggerCharacters: ["(", ","],
        provideSignatureHelp: async (model, position) => {
          try {
            const sigs = await jediRequest<JediSignature[]>(
              "/api/signature",
              model.getValue(),
              position.lineNumber,
              position.column - 1
            );
            if (!sigs?.length) return null;
            return {
              value: {
                signatures: sigs.map((s) => ({
                  label: s.label,
                  parameters: s.params.map((p) => ({
                    label: p.name,
                    documentation: p.description,
                  })),
                })),
                activeSignature: 0,
                activeParameter: sigs[0].index ?? 0,
              },
              dispose: () => {},
            };
          } catch {
            return null;
          }
        },
      })
    );

    // ── Definition provider ──────────────────────────────
    disposablesRef.current.push(
      monaco.languages.registerDefinitionProvider("python", {
        provideDefinition: async (model, position) => {
          try {
            const defs = await jediRequest<JediDefinition[]>(
              "/api/definition",
              model.getValue(),
              position.lineNumber,
              position.column - 1
            );
            if (!defs?.length) return null;
            const results: languages.Definition[] = [];
            for (const d of defs) {
              if (!d.module_path || !d.line) continue;
              const uri = "file://" + d.module_path;
              const existing = monaco.editor
                .getModels()
                .find((m: any) => m._uri === uri);
              if (!existing) {
                try {
                  const res = await fetch(
                    `${API}/api/read-file?path=${encodeURIComponent(d.module_path)}`
                  );
                  if (!res.ok) continue;
                  const content = await res.text();
                  const newModel = monaco.editor.createModel(
                    content,
                    "python",
                    monaco.Uri.parse(uri)
                  );
                  (newModel as any)._uri = uri;
                } catch {
                  continue;
                }
              }
              results.push({
                uri: monaco.Uri.parse(uri),
                range: new monaco.Range(
                  d.line,
                  d.column + 1,
                  d.line,
                  d.column + 1
                ),
              });
            }
            return results;
          } catch {
            return null;
          }
        },
      })
    );

    // ── Track model changes for navigation ───────────────
    ed.onDidChangeModel(() => {
      const model = ed.getModel();
      if (!model || !(model as any)._uri) return;
      const uri = (model as any)._uri as string;
      const ro = uri !== mainDocUri;
      ed.updateOptions({ readOnly: ro });
      setIsReadOnly(ro);
      const parts = uri.split("/");
      setFilename(parts.slice(-2).join("/"));
      setNavHistory((prev) => {
        const next = [...prev.slice(0, historyIdx + 1), { uri, line: ed.getPosition()?.lineNumber || 1 }];
        setHistoryIdx(next.length - 1);
        return next;
      });
    });

    // ── Keyboard shortcuts ───────────────────────────────
    ed.addAction({
      id: "nav-back",
      label: "Go Back",
      keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.LeftArrow],
      run: () => goBack(),
    });
    ed.addAction({
      id: "nav-forward",
      label: "Go Forward",
      keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.RightArrow],
      run: () => goForward(),
    });

    // ── Diagnostics + source tracking on content change ──
    ed.onDidChangeModelContent(() => {
      if (diagTimerRef.current) clearTimeout(diagTimerRef.current);
      diagTimerRef.current = setTimeout(() => {
        runDiagnostics();
        setEditorSource(ed.getValue());
      }, 500);
    });
    setEditorSource(ed.getValue());
    runDiagnostics();
  };

  return (
    <div style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
      {/* Toolbar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          padding: "6px 16px",
          background: "#252526",
          borderBottom: "1px solid #3c3c3c",
          fontSize: 13,
          flexShrink: 0,
        }}
      >
        <button
          onClick={goBack}
          disabled={historyIdx <= 0}
          style={{
            background: "#3c3c3c",
            color: "#ccc",
            border: "none",
            padding: "2px 8px",
            borderRadius: 3,
            cursor: "pointer",
            opacity: historyIdx <= 0 ? 0.3 : 1,
          }}
        >
          ←
        </button>
        <button
          onClick={goForward}
          disabled={historyIdx >= navHistory.length - 1}
          style={{
            background: "#3c3c3c",
            color: "#ccc",
            border: "none",
            padding: "2px 8px",
            borderRadius: 3,
            cursor: "pointer",
            opacity: historyIdx >= navHistory.length - 1 ? 0.3 : 1,
          }}
        >
          →
        </button>
        <span style={{ color: "#e0e0e0", fontWeight: 600 }}>{filename}</span>
        {isReadOnly && (
          <span style={{ color: "#888", fontSize: 11 }}>(read-only)</span>
        )}
        <span style={{ flex: 1 }} />
        <span style={{ color: "#888", fontSize: 12 }}>{diagnosticText}</span>
        <span style={{ color: "#4ec9b0", fontSize: 12 }}>Ready</span>
      </div>

      {/* Library Cell */}
      <LibraryCell clientId={CLIENT_ID} editorSource={editorSource} />

      {/* Editor */}
      <div style={{ flex: 1 }}>
        <Editor
          height="100%"
          language="python"
          theme="vs-dark"
          onMount={handleMount}
          options={{
            minimap: { enabled: false },
            fontSize: 14,
            scrollBeyondLastLine: false,
            automaticLayout: true,
          }}
        />
      </div>
    </div>
  );
}
