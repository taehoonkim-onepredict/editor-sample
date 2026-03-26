"use client";

import dynamic from "next/dynamic";

const PythonEditor = dynamic(() => import("./components/PythonEditor"), {
  ssr: false,
  loading: () => (
    <div style={{ height: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "#1e1e1e", color: "#888" }}>
      Loading editor...
    </div>
  ),
});

export default function Home() {
  return <PythonEditor />;
}
