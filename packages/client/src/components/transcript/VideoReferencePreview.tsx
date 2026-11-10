import { useEffect, useState } from "react";
import { useT } from "../../i18n/index.js";

/** Only accepted local files get an object URL; removal/send/unmount releases it. */
export function VideoReferencePreview({ file }: { file: File }) {
  const t = useT();
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const preview = URL.createObjectURL(file);
    setUrl(preview);
    setFailed(false);
    return () => URL.revokeObjectURL(preview);
  }, [file]);

  return (
    <div className="w-64 max-w-full space-y-1 p-1" data-video-reference>
      {failed ? (
        <p role="status" className="text-muted-foreground">{t("session.transcript.videoPreviewUnavailable")}</p>
      ) : (
        <video
          src={url}
          controls
          playsInline
          preload="metadata"
          aria-label={t("session.transcript.videoPreview", { name: file.name })}
          className="max-h-36 w-full rounded bg-black"
          onError={() => setFailed(true)}
        />
      )}
      <p className="break-words text-muted-foreground">
        {t("session.transcript.videoSource", { name: file.name, bytes: file.size })}
      </p>
      <p className="text-muted-foreground">{t("session.transcript.videoPathOnly")}</p>
    </div>
  );
}
