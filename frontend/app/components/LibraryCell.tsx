"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

interface Module {
  name: string;        // 파일명 (e.g. "utils.py" or "mypackage")
  module_name: string; // import 이름 (e.g. "utils" or "mypackage")
  size: number;
  is_package?: boolean;
  file_count?: number;
}

interface LibraryCellProps {
  clientId: string;
  editorSource: string;
}

/**
 * 소스코드에서 import된 모듈 이름을 추출합니다.
 */
function parseImports(source: string): Set<string> {
  const imports = new Set<string>();
  for (const line of source.split("\n")) {
    const trimmed = line.trim();
    const fromMatch = trimmed.match(/^from\s+([a-zA-Z_]\w*)/);
    if (fromMatch) {
      imports.add(fromMatch[1].toLowerCase());
      continue;
    }
    const importMatch = trimmed.match(/^import\s+(.+)/);
    if (importMatch) {
      const parts = importMatch[1].split(",");
      for (const part of parts) {
        const name = part.trim().split(/\s+/)[0].split(".")[0];
        if (name) imports.add(name.toLowerCase());
      }
    }
  }
  return imports;
}

export default function LibraryCell({ clientId, editorSource }: LibraryCellProps) {
  const [modules, setModules] = useState<Module[]>([]);
  const [uploading, setUploading] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const fetchModules = useCallback(async () => {
    try {
      const res = await fetch(`${API}/api/modules/${clientId}`);
      const data: Module[] = await res.json();
      setModules(data);
    } catch {
      setError("Failed to load modules");
    }
  }, [clientId]);

  useEffect(() => {
    fetchModules();
  }, [fetchModules]);

  const importedModules = useMemo(() => parseImports(editorSource), [editorSource]);

  // 모듈을 imported / installed-not-imported 로 분류
  const importedList = useMemo(
    () => modules.filter((m) => importedModules.has(m.module_name.toLowerCase())),
    [modules, importedModules]
  );
  const installedList = useMemo(
    () => modules.filter((m) => !importedModules.has(m.module_name.toLowerCase())),
    [modules, importedModules]
  );

  async function handleUpload(files: FileList | null) {
    if (!files || files.length === 0) return;
    setUploading(true);
    setError(null);

    try {
      for (const file of Array.from(files)) {
        if (!file.name.endsWith(".py")) {
          setError(`Skipped ${file.name}: only .py files allowed`);
          continue;
        }
        const formData = new FormData();
        formData.append("file", file);
        const res = await fetch(`${API}/api/modules/${clientId}/upload`, {
          method: "POST",
          body: formData,
        });
        const result = await res.json();
        if (!result.success) {
          setError(result.error || `Failed to upload ${file.name}`);
        }
      }
      await fetchModules();
    } catch {
      setError("Upload failed");
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function handleDelete(moduleName: string) {
    setDeleting(moduleName);
    setError(null);
    try {
      const res = await fetch(`${API}/api/modules/${clientId}/${moduleName}`, {
        method: "DELETE",
      });
      const result = await res.json();
      if (!result.success) {
        setError(result.error || "Delete failed");
      }
      await fetchModules();
    } catch {
      setError("Network error");
    } finally {
      setDeleting(null);
    }
  }

  return (
    <div style={styles.container}>
      {/* Installed & Imported Libraries */}
      <div style={styles.section}>
        <div style={styles.sectionLabel}>Installed & Imported Libraries</div>
        <div style={styles.chipRow}>
          {modules.length === 0 && (
            <span style={styles.emptyText}>No modules uploaded</span>
          )}
          {importedList.map((m) => (
            <button
              key={m.module_name}
              onClick={() => handleDelete(m.module_name)}
              disabled={deleting === m.module_name}
              style={styles.importedChip}
              title={`${m.name} (imported, click to remove)`}
            >
              {deleting === m.module_name ? "…" : "✓"} {m.module_name}
            </button>
          ))}
          {installedList.map((m) => (
            <button
              key={m.module_name}
              onClick={() => handleDelete(m.module_name)}
              disabled={deleting === m.module_name}
              style={styles.installedChip}
              title={`${m.name} (not imported, click to remove)`}
            >
              {deleting === m.module_name ? "…" : "○"} {m.module_name}
            </button>
          ))}
        </div>
      </div>

      {/* Upload */}
      <div style={styles.section}>
        <div style={styles.sectionLabel}>Add Modules</div>
        <div style={styles.chipRow}>
          <input
            ref={fileInputRef}
            type="file"
            accept=".py"
            multiple
            style={{ display: "none" }}
            onChange={(e) => handleUpload(e.target.files)}
          />
          <button
            onClick={() => fileInputRef.current?.click()}
            style={styles.addBtn}
            disabled={uploading}
          >
            {uploading ? "Uploading…" : "+ Upload .py"}
          </button>
        </div>
      </div>

      {error && <div style={styles.error}>{error}</div>}
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  container: {
    padding: "12px 16px",
    background: "#2d2d2d",
    borderBottom: "1px solid #3c3c3c",
    fontSize: 13,
    flexShrink: 0,
  },
  section: {
    marginBottom: 8,
  },
  sectionLabel: {
    color: "#888",
    fontSize: 11,
    marginBottom: 6,
    textTransform: "uppercase",
    letterSpacing: 0.5,
  },
  chipRow: {
    display: "flex",
    flexWrap: "wrap" as const,
    gap: 6,
    alignItems: "center",
  },
  importedChip: {
    background: "#1a3a1a",
    color: "#4ec9b0",
    border: "1px solid #2d5a2d",
    borderRadius: 14,
    padding: "3px 12px",
    fontSize: 12,
    cursor: "pointer",
  },
  installedChip: {
    background: "#2d2d2d",
    color: "#666",
    border: "1px solid #444",
    borderRadius: 14,
    padding: "3px 12px",
    fontSize: 12,
    cursor: "pointer",
  },
  addBtn: {
    background: "#3c3c3c",
    color: "#ccc",
    border: "1px solid #555",
    borderRadius: 14,
    padding: "4px 14px",
    fontSize: 12,
    cursor: "pointer",
  },
  emptyText: {
    color: "#555",
    fontStyle: "italic",
    fontSize: 12,
  },
  error: {
    color: "#f44747",
    fontSize: 11,
    marginTop: 6,
  },
};
