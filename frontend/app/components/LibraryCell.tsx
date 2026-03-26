"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

interface UploadedModule {
  name: string;
  module_name: string;
  size: number;
  is_package?: boolean;
}

interface VenvPackage {
  name: string;
  version: string;
  source: "venv";
}

interface LibraryCellProps {
  clientId: string;
  editorSource: string;
}

// pip 패키지명 → import 이름 매핑
const IMPORT_NAME_MAP: Record<string, string> = {
  pillow: "pil",
  "scikit-learn": "sklearn",
  "python-dateutil": "dateutil",
  pyyaml: "yaml",
  beautifulsoup4: "bs4",
  "opencv-python": "cv2",
};

function pkgToImportName(name: string): string {
  const lower = name.toLowerCase();
  return IMPORT_NAME_MAP[lower] || lower.replace(/-/g, "_");
}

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
      for (const part of importMatch[1].split(",")) {
        const name = part.trim().split(/\s+/)[0].split(".")[0];
        if (name) imports.add(name.toLowerCase());
      }
    }
  }
  return imports;
}

// 통합 아이템 타입
interface LibItem {
  name: string;          // 표시 이름
  importName: string;    // import 시 사용하는 이름
  source: "uploaded" | "venv";
  detail?: string;       // 버전 등 부가 정보
}

export default function LibraryCell({ clientId, editorSource }: LibraryCellProps) {
  const [uploadedModules, setUploadedModules] = useState<UploadedModule[]>([]);
  const [venvPackages, setVenvPackages] = useState<VenvPackage[]>([]);
  const [uploading, setUploading] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const fetchModules = useCallback(async () => {
    try {
      const res = await fetch(`${API}/api/modules/${clientId}`);
      const data = await res.json();
      setUploadedModules(data.uploaded || []);
      setVenvPackages(data.venv_packages || []);
    } catch {
      setError("Failed to load modules");
    }
  }, [clientId]);

  useEffect(() => {
    fetchModules();
  }, [fetchModules]);

  const importedModules = useMemo(() => parseImports(editorSource), [editorSource]);

  // 업로드 모듈 + venv 패키지를 통합 리스트로
  const allItems: LibItem[] = useMemo(() => {
    const items: LibItem[] = [];
    for (const m of uploadedModules) {
      items.push({
        name: m.module_name,
        importName: m.module_name.toLowerCase(),
        source: "uploaded",
        detail: m.is_package ? "package" : ".py",
      });
    }
    for (const p of venvPackages) {
      items.push({
        name: p.name,
        importName: pkgToImportName(p.name),
        source: "venv",
        detail: p.version,
      });
    }
    return items;
  }, [uploadedModules, venvPackages]);

  const importedList = useMemo(
    () => allItems.filter((item) => importedModules.has(item.importName)),
    [allItems, importedModules]
  );
  const installedList = useMemo(
    () => allItems.filter((item) => !importedModules.has(item.importName)),
    [allItems, importedModules]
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
      {/* Installed & Imported */}
      <div style={styles.section}>
        <div style={styles.sectionLabel}>Installed & Imported Libraries</div>
        <div style={styles.chipRow}>
          {allItems.length === 0 && (
            <span style={styles.emptyText}>No modules</span>
          )}
          {importedList.map((item) => (
            <button
              key={`${item.source}-${item.name}`}
              onClick={item.source === "uploaded" ? () => handleDelete(item.name) : undefined}
              disabled={deleting === item.name}
              style={styles.importedChip}
              title={`${item.name} (${item.detail || item.source})${item.source === "uploaded" ? " — click to remove" : ""}`}
            >
              {deleting === item.name ? "…" : "✓"} {item.name}
              {item.source === "venv" && (
                <span style={styles.venvBadge}>pip</span>
              )}
            </button>
          ))}
          {installedList.map((item) => (
            <button
              key={`${item.source}-${item.name}`}
              onClick={item.source === "uploaded" ? () => handleDelete(item.name) : undefined}
              disabled={deleting === item.name}
              style={styles.installedChip}
              title={`${item.name} (${item.detail || item.source})${item.source === "uploaded" ? " — click to remove" : ""}`}
            >
              {deleting === item.name ? "…" : "○"} {item.name}
              {item.source === "venv" && (
                <span style={styles.venvBadge}>pip</span>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* Add Modules */}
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
  section: { marginBottom: 8 },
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
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
  },
  installedChip: {
    background: "#2d2d2d",
    color: "#666",
    border: "1px solid #444",
    borderRadius: 14,
    padding: "3px 12px",
    fontSize: 12,
    cursor: "pointer",
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
  },
  venvBadge: {
    background: "#3c3c3c",
    color: "#888",
    borderRadius: 4,
    padding: "0 4px",
    fontSize: 9,
    marginLeft: 2,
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
