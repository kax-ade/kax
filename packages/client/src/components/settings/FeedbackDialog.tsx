import { useEffect, useId, useRef, useState } from "react";
import { useT } from "../../i18n/index.js";
import { usePlatform } from "../../platform/context.js";
import { saveStudioExport } from "../../platform/studio-export.js";
import { FEEDBACK_TEXT_LIMIT, feedbackBytes, feedbackPicture, feedbackText, type FeedbackPicture } from "../../diagnostics/feedback.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { Textarea } from "../ui/textarea.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog.js";

const ISSUE_URL = "https://github.com/Gear-for-games/gear-cadre/issues/new";

export function FeedbackDialog({ buildDiagnostics, homeDir, onClose, onDiagnosticsSelected, save = saveStudioExport, readPicture = feedbackPicture }: {
  buildDiagnostics: () => string;
  homeDir?: string | undefined;
  onClose: () => void;
  onDiagnosticsSelected?: (() => void) | undefined;
  save?: typeof saveStudioExport;
  readPicture?: typeof feedbackPicture;
}) {
  const t = useT();
  const platform = usePlatform();
  const id = useId();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [includeDiagnostics, setIncludeDiagnostics] = useState(false);
  const [picture, setPicture] = useState<FeedbackPicture | null>(null);
  const [loadingPicture, setLoadingPicture] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const generation = useRef(0);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  function edit() { setPreview(null); setMessage(""); setError(""); }
  async function selectPicture(file: File | undefined) {
    edit();
    const current = ++generation.current;
    setPicture(null);
    setLoadingPicture(file !== undefined);
    if (!file) return;
    try {
      const next = await readPicture(file);
      if (mounted.current && generation.current === current) setPicture(next);
    } catch {
      if (mounted.current && generation.current === current) setError(t("settings.feedback.imageFailed"));
    } finally {
      if (mounted.current && generation.current === current) setLoadingPicture(false);
    }
  }
  async function exportReport() {
    if (preview === null || busy || loadingPicture) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const result = await save("cadre-feedback.json", "application/json", feedbackBytes(preview, picture));
      if (mounted.current) setMessage(t(result.saved ? result.confirmed ? "settings.feedback.saved" : "settings.feedback.downloaded" : "settings.feedback.cancelled"));
    } catch {
      if (mounted.current) setError(t("settings.feedback.saveFailed"));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
    <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto" data-testid="feedback-dialog">
      <DialogHeader>
        <DialogTitle>{t("settings.feedback.title")}</DialogTitle>
        <DialogDescription>{t("settings.feedback.hint")}</DialogDescription>
      </DialogHeader>
      <div className="grid gap-3">
        <div className="grid gap-1 text-sm"><label htmlFor={`${id}-title`}>{t("settings.feedback.subject")}</label>
          <Input id={`${id}-title`} value={title} maxLength={200} disabled={busy} onChange={(e) => { edit(); setTitle(e.target.value); }} />
        </div>
        <div className="grid gap-1 text-sm"><label htmlFor={`${id}-description`}>{t("settings.feedback.description")}</label>
          <Textarea id={`${id}-description`} rows={4} maxLength={FEEDBACK_TEXT_LIMIT} value={description} disabled={busy} onChange={(e) => { edit(); setDescription(e.target.value); }} />
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={includeDiagnostics} disabled={busy} onChange={(e) => { edit(); setIncludeDiagnostics(e.target.checked); if (e.target.checked) onDiagnosticsSelected?.(); }} />
          {t("settings.feedback.diagnostics")}
        </label>
        <label htmlFor={`${id}-picture`} className="grid gap-1 text-sm">{t("settings.feedback.picture")}
          <input id={`${id}-picture`} type="file" accept="image/png,image/jpeg,image/webp" disabled={busy} onChange={(e) => { void selectPicture(e.target.files?.[0]); e.target.value = ""; }} />
        </label>
        <p className="text-xs text-muted-foreground">{t("settings.feedback.pictureHint")}</p>
        {loadingPicture ? <p role="status">{t("settings.feedback.imageLoading")}</p> : null}
        {picture ? <figure className="grid gap-1">
          <img src={picture.dataUrl} alt={t("settings.feedback.picturePreview")} className="max-h-48 max-w-full rounded border object-contain" />
          <Button variant="ghost" size="sm" className="justify-self-start" disabled={busy} onClick={() => { generation.current++; edit(); setPicture(null); }}>{t("settings.feedback.removePicture")}</Button>
        </figure> : null}
        <Button variant="outline" disabled={busy || loadingPicture || !title.trim() || !description.trim()} onClick={() => {
          setMessage(""); setError("");
          try { setPreview(feedbackText(title, description, includeDiagnostics ? buildDiagnostics() : undefined, homeDir)); }
          catch { setError(t("settings.feedback.previewFailed")); }
        }}>{t("settings.feedback.review")}</Button>
        {preview !== null ? <div className="grid gap-1 text-sm"><label htmlFor={`${id}-preview`}>{t("settings.feedback.preview")}</label>
          <Textarea id={`${id}-preview`} readOnly rows={8} className="font-mono text-xs" value={preview} />
        </div> : null}
        {message ? <p role="status" className="text-xs">{message}</p> : null}
        {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      </div>
      <DialogFooter className="flex-wrap">
        <Button variant="ghost" disabled={busy} onClick={onClose}>{t("settings.feedback.close")}</Button>
        <Button variant="outline" disabled={busy} onClick={() => { setError(""); void Promise.resolve().then(() => platform.openExternal(ISSUE_URL)).catch(() => { if (mounted.current) setError(t("settings.feedback.browserFailed", { url: ISSUE_URL })); }); }}>{t("settings.feedback.openIssue")}</Button>
        <Button disabled={busy || loadingPicture || preview === null} onClick={() => void exportReport()}>{t(busy ? "settings.feedback.saving" : "settings.feedback.save")}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
