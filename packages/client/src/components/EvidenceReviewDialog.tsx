import { useEffect, useState, useSyncExternalStore } from "react";
import { evidenceReviewPending, onEvidenceReview } from "../evidence/review.js";
import { LOCAL_CUSTODY_LABEL } from "../evidence/localCustody.js";
import type { SealedEvidence } from "../evidence/image.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";

function EvidenceImage({ evidence, index, count }: { evidence: SealedEvidence; index: number; count: number }) {
  const receipt = evidence.receipt;
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const value = URL.createObjectURL(new Blob([new Uint8Array(evidence.copyBytes())], { type: receipt.image.mime }));
    setUrl(value); return () => URL.revokeObjectURL(value);
  }, [evidence, receipt.image.mime]);
  const source = receipt.source;
  return <figure className="min-w-0 space-y-1 rounded border p-2">
    <figcaption className="text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
      {count === 2 ? index === 0 ? "Before" : "After" : `Evidence ${index + 1}`} · {receipt.image.width} × {receipt.image.height} · {receipt.representation}
      {"\n"}{new Date(receipt.capturedAt).toLocaleString()} · elapsed {Math.round(receipt.elapsedMs)} ms
      {"\n"}{source.kind === "native-game" ? `Game ${source.runId}\nBuild ${source.revision}\nEntry ${source.entry}` : source.kind === "image" ? `Image ${source.path}\nRevision ${source.revision}` : `Model view · viewer-supplied association, unverified\n${source.resources.map(r => `${r.path} · ${r.sha256}`).join("\n")}\nView settings (unverified): ${source.settings}`}
      {"\n"}SHA-256 {receipt.image.sha256}
    </figcaption>
    {url && <img src={url} alt={count === 2 ? index === 0 ? "Before evidence" : "After evidence" : "Selected evidence"} style={{ imageOrientation: "none" }} className="max-h-80 w-full object-contain" />}
  </figure>;
}

/** The host presents complete text and sealed pixels; plugins cannot grant their own approval. */
export function EvidenceReviewDialog() {
  const request = useSyncExternalStore(onEvidenceReview, evidenceReviewPending);
  useEffect(() => () => request?.finish(false), [request]);
  return <Dialog open={request !== undefined} onOpenChange={open => { if (!open) request?.finish(false); }}>
    <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-4xl">
      <DialogHeader><DialogTitle>{request?.title}</DialogTitle><DialogDescription>{request?.description}</DialogDescription></DialogHeader>
      <p className="text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">{request?.pluginId}{"\n"}{request?.workspace}{request?.destination ? `\nDestination: ${request.destination}` : ""}</p>
      <p className="text-xs text-muted-foreground">{LOCAL_CUSTODY_LABEL}</p>
      {request?.text !== undefined && <pre className="max-h-72 overflow-auto rounded border p-3 font-sans text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{request.text}</pre>}
      {request?.retainedAttachments?.map((attachment, index) => <div key={index} className="rounded border p-3 text-sm">
        <p>Retained ordinary attachment: {attachment.name}</p>
        {attachment.description && <pre className="max-h-40 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{attachment.description}</pre>}
        {attachment.file && <Button variant="outline" onClick={() => {
          const url = URL.createObjectURL(attachment.file!), link = document.createElement("a");
          link.href = url; link.download = attachment.name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
        }}>Download retained original</Button>}
      </div>)}
      <div className={request?.evidence.length === 2 ? "grid gap-3 sm:grid-cols-2" : "grid gap-3"}>
        {request?.evidence.map((evidence, index) => <EvidenceImage key={evidence.receipt.id} evidence={evidence} index={index} count={request.evidence.length} />)}
      </div>
      <DialogFooter><Button variant="ghost" onClick={() => request?.finish(false)}>Cancel</Button><Button onClick={() => request?.finish(true)}>{request?.confirmLabel}</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}
