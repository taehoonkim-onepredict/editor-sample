"use client";

import { useState, useEffect, useCallback, useMemo } from "react";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

interface Package {
  name: string;
  version: string;
}

interface LibraryCellProps {
  clientId: string;
  editorSource: string;
  availableExtensions?: string[];
  onPackagesChange?: (packages: Package[]) => void;
}

// 시스템 패키지 (Library Cell에 표시하지 않음)
const SYSTEM_PKGS = new Set([
  // Python/pip core
  "pip", "setuptools", "wheel",
  // Jedi (코드 분석 엔진)
  "jedi", "parso",
  // FastAPI server dependencies
  "fastapi", "uvicorn", "starlette", "pydantic",
  "pydantic-core", "annotated-types", "typing-extensions",
  "typing-inspection", "annotated-doc", "anyio", "click",
  "h11", "httptools", "idna", "sniffio", "uvloop",
  "watchfiles", "websockets", "python-dotenv", "pyyaml",
  // 흔한 transitive dependencies (직접 import하지 않는 것들)
  "blinker", "itsdangerous", "jinja2", "markupsafe", "werkzeug",
  "six", "python-dateutil", "pytz", "tzdata",
  "certifi", "charset-normalizer", "urllib3",
]);

/**
 * 소스코드에서 import된 모듈 이름을 추출합니다.
 *
 * 지원 패턴:
 *   import numpy
 *   import numpy as np
 *   from numpy import array
 *   from numpy.linalg import norm
 *   import os, sys, json
 */
function parseImports(source: string): Set<string> {
  const imports = new Set<string>();
  for (const line of source.split("\n")) {
    const trimmed = line.trim();

    // "from xxx.yyy import ..." → xxx
    const fromMatch = trimmed.match(/^from\s+([a-zA-Z_]\w*)/);
    if (fromMatch) {
      imports.add(fromMatch[1].toLowerCase());
      continue;
    }

    // "import xxx, yyy as z, ..." → xxx, yyy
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

// pip 패키지명과 import 이름이 다른 경우 매핑
const IMPORT_NAME_MAP: Record<string, string> = {
  "pillow": "pil",
  "scikit-learn": "sklearn",
  "python-dateutil": "dateutil",
  "pyyaml": "yaml",
  "beautifulsoup4": "bs4",
  "opencv-python": "cv2",
};

function packageToImportName(pkgName: string): string {
  const lower = pkgName.toLowerCase();
  return IMPORT_NAME_MAP[lower] || lower.replace(/-/g, "_");
}

export default function LibraryCell({
  clientId,
  editorSource,
  availableExtensions = ["numpy", "pandas", "requests", "flask", "sqlalchemy", "scipy"],
  onPackagesChange,
}: LibraryCellProps) {
  const [installed, setInstalled] = useState<Package[]>([]);
  const [installing, setInstalling] = useState<string | null>(null);
  const [uninstalling, setUninstalling] = useState<string | null>(null);
  const [customPkg, setCustomPkg] = useState("");
  const [showCustomInput, setShowCustomInput] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchPackages = useCallback(async () => {
    try {
      const res = await fetch(`${API}/api/packages/${clientId}`);
      const pkgs: Package[] = await res.json();
      setInstalled(pkgs);
      onPackagesChange?.(pkgs);
    } catch {
      setError("Failed to load packages");
    }
  }, [clientId, onPackagesChange]);

  useEffect(() => {
    fetchPackages();
  }, [fetchPackages]);

  // 소스코드에서 import된 모듈 이름 추출
  const importedModules = useMemo(() => parseImports(editorSource), [editorSource]);

  // 사용자 패키지 (시스템 패키지 제외)
  const userPackages = useMemo(
    () => installed.filter((p) => !SYSTEM_PKGS.has(p.name.toLowerCase())),
    [installed]
  );

  // 설치됨 + import됨 (Installed & Imported)
  const importedPackages = useMemo(
    () =>
      userPackages.filter((p) =>
        importedModules.has(packageToImportName(p.name))
      ),
    [userPackages, importedModules]
  );

  // 설치됨 + import 안 됨 (Installed but not imported)
  const installedNotImported = useMemo(
    () =>
      userPackages.filter(
        (p) => !importedModules.has(packageToImportName(p.name))
      ),
    [userPackages, importedModules]
  );

  const installedNames = new Set(installed.map((p) => p.name.toLowerCase()));

  // 미설치 확장 목록
  const available = availableExtensions.filter(
    (name) => !installedNames.has(name.toLowerCase())
  );

  async function handleInstall(pkg: string) {
    setInstalling(pkg);
    setError(null);
    try {
      const res = await fetch(`${API}/api/packages/install`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: clientId, package: pkg }),
      });
      const result = await res.json();
      if (!result.success) {
        setError(result.error || "Install failed");
      }
      await fetchPackages();
    } catch {
      setError("Network error");
    } finally {
      setInstalling(null);
    }
  }

  async function handleUninstall(pkg: string) {
    setUninstalling(pkg);
    setError(null);
    try {
      const res = await fetch(`${API}/api/packages/uninstall`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: clientId, package: pkg }),
      });
      const result = await res.json();
      if (!result.success) {
        setError(result.error || "Uninstall failed");
      }
      await fetchPackages();
    } catch {
      setError("Network error");
    } finally {
      setUninstalling(null);
    }
  }

  async function handleCustomInstall() {
    if (!customPkg.trim()) return;
    await handleInstall(customPkg.trim());
    setCustomPkg("");
    setShowCustomInput(false);
  }

  return (
    <div style={styles.container}>
      {/* Installed & Imported Libraries */}
      <div style={styles.section}>
        <div style={styles.sectionLabel}>Installed & Imported Libraries</div>
        <div style={styles.chipRow}>
          {importedPackages.length === 0 && (
            <span style={styles.emptyText}>No imported libraries</span>
          )}
          {importedPackages.map((pkg) => (
            <button
              key={pkg.name}
              onClick={() => handleUninstall(pkg.name)}
              disabled={uninstalling === pkg.name}
              style={styles.importedChip}
              title={`${pkg.name}==${pkg.version} (click to uninstall)`}
            >
              {uninstalling === pkg.name ? "…" : "✓"} {pkg.name}
            </button>
          ))}
          {/* 설치됨 + import 안 됨 → 흐리게 표시 */}
          {installedNotImported.map((pkg) => (
            <button
              key={pkg.name}
              onClick={() => handleUninstall(pkg.name)}
              disabled={uninstalling === pkg.name}
              style={styles.installedChip}
              title={`${pkg.name}==${pkg.version} (installed but not imported, click to uninstall)`}
            >
              {uninstalling === pkg.name ? "…" : "○"} {pkg.name}
            </button>
          ))}
        </div>
      </div>

      {/* Available Extensions */}
      <div style={styles.section}>
        <div style={styles.sectionLabel}>Available Extensions</div>
        <div style={styles.chipRow}>
          {available.map((name) => (
            <button
              key={name}
              onClick={() => handleInstall(name)}
              disabled={installing !== null}
              style={styles.availableChip}
            >
              {installing === name ? "…" : "+"} {name}
            </button>
          ))}
          {showCustomInput ? (
            <div style={styles.customInputRow}>
              <input
                style={styles.customInput}
                placeholder="package name"
                value={customPkg}
                onChange={(e) => setCustomPkg(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleCustomInstall()}
                autoFocus
              />
              <button style={styles.customBtn} onClick={handleCustomInstall}>
                Install
              </button>
              <button
                style={styles.customCancelBtn}
                onClick={() => {
                  setShowCustomInput(false);
                  setCustomPkg("");
                }}
              >
                ✕
              </button>
            </div>
          ) : (
            <button
              onClick={() => setShowCustomInput(true)}
              style={styles.addBtn}
              disabled={installing !== null}
            >
              +
            </button>
          )}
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
  availableChip: {
    background: "#3c3c3c",
    color: "#ccc",
    border: "1px solid #555",
    borderRadius: 14,
    padding: "3px 12px",
    fontSize: 12,
    cursor: "pointer",
  },
  addBtn: {
    background: "transparent",
    color: "#888",
    border: "1px dashed #555",
    borderRadius: 14,
    padding: "3px 10px",
    fontSize: 14,
    cursor: "pointer",
    lineHeight: 1,
  },
  customInputRow: {
    display: "flex",
    gap: 4,
    alignItems: "center",
  },
  customInput: {
    background: "#1e1e1e",
    color: "#ccc",
    border: "1px solid #555",
    borderRadius: 4,
    padding: "3px 8px",
    fontSize: 12,
    width: 120,
    outline: "none",
  },
  customBtn: {
    background: "#0e639c",
    color: "#fff",
    border: "none",
    borderRadius: 4,
    padding: "3px 8px",
    fontSize: 12,
    cursor: "pointer",
  },
  customCancelBtn: {
    background: "transparent",
    color: "#888",
    border: "none",
    fontSize: 14,
    cursor: "pointer",
    padding: "0 4px",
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
