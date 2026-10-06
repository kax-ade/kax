import { useState } from "react";
import { useT } from "../../i18n/index.js";
import { useSessionState } from "../../react/context.js";
import { Avatar } from "../Avatar.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { Label } from "../ui/label.js";

export function LocalProfileSettings() {
  const t = useT();
  const userId = useSessionState((s) => s.userId);
  const name = useSessionState((s) => s.name);
  const setName = useSessionState((s) => s.setName);
  const [draft, setDraft] = useState(name);
  const [seen, setSeen] = useState(name);
  if (seen !== name) {
    setSeen(name);
    setDraft(name);
  }

  return (
    <section className="grid min-w-0 gap-3 border-b border-border pb-4">
      <h3 className="text-sm font-medium">{t("settings.localProfile.heading")}</h3>
      <div className="flex min-w-0 items-center gap-3">
        <Avatar userId={userId} name={name} size={32} letters={2} />
        <form
          className="grid min-w-0 flex-1 gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (draft.trim() !== "") setName(draft);
          }}
        >
          <Label htmlFor="settings-local-display-name">{t("settings.localProfile.displayName")}</Label>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Input
              id="settings-local-display-name"
              className="min-w-0 flex-1 basis-40"
              autoComplete="nickname"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
            <Button type="submit" variant="secondary" disabled={draft.trim() === "" || draft.trim() === name}>
              {t("settings.localProfile.save")}
            </Button>
          </div>
        </form>
      </div>
    </section>
  );
}
