import Editor from "@monaco-editor/react";
import "./monacoSetup.js";

export interface MonacoEditorProps {
  value: string;
  language?: string;
  theme?: string;
  onChange: (value: string) => void;
}

export function MonacoEditor({ value, language, theme, onChange }: MonacoEditorProps) {
  return (
    <Editor
      height="100%"
      value={value}
      language={language}
      theme={theme ?? "vs-dark"}
      onChange={(v) => onChange(v ?? "")}
      options={{ minimap: { enabled: false }, fontFamily: "var(--font-mono)", automaticLayout: true }}
    />
  );
}
