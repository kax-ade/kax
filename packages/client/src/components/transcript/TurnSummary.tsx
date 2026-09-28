/**
 * The per-turn summary area: what a round left behind, drawn once at the end of it.
 *
 * # A container other features add sections to
 *
 * Several features want a place at the end of an assistant turn — the images it produced (here),
 * the files it edited with a way to review them (`components/diff/TurnEditsCard.tsx`), the subagents
 * it ran (`TurnSubagents.tsx`), and whatever comes next. So
 * the area is a **list of sections** rather than a component each of them edits: a feature adds an
 * entry to {@link TURN_SUMMARY_SECTIONS} with an `order`, and its `Component` returns `null` for a turn
 * it has nothing to say about. A turn where every section is empty draws nothing at all — no border,
 * no gap — so a turn that only answered a question looks exactly as it did before this existed.
 *
 * Orders leave room between them on purpose: `10` for an edited-files card, `20` for images, so a
 * later section can sit between the two without renumbering anybody.
 *
 * # Outside the fold
 *
 * `RoundBlock` renders this **after** the reply and outside `RoundContext`'s fold, so a finished
 * round that folded its work away still shows what the work produced. That is the point of a
 * summary: the tool call that wrote `chart.png` is scrollback; the chart is the answer.
 */

import { Fragment, type ReactNode } from "react";

import { useT } from "../../i18n/index.js";
import { useFileLinkHost } from "./fileLinks.js";
import { resolveFilePath } from "./pathScope.js";
import type { Round } from "./rounds.js";
import { ImageStrip } from "../chatImages/ChatImages.js";
import type { GalleryImage } from "../chatImages/source.js";
import type { TurnImage } from "./turnImages.js";
import { imageMimeType } from "../markdown/images.js";
import { TurnEditsCard } from "../diff/TurnEditsCard.js";
import { TurnSubagentsSection } from "./TurnSubagents.js";

/** What a section is told about the turn it summarises. */
export interface TurnSummarySectionProps {
  readonly round: Round;
  readonly sessionId: string;
  /** The round is still going; a section may prefer to wait for it to end. */
  readonly running: boolean;
}

export interface TurnSummarySection {
  /** Stable, and the React key. */
  readonly id: string;
  /** Lower draws first. See the header for the gaps. */
  readonly order: number;
  /** A component, so a section may use hooks. Returns `null` when it has nothing for this turn. */
  readonly Component: (props: TurnSummarySectionProps) => ReactNode;
}

/**
 * Turn the round's images into what the strip draws, resolving each file against the session.
 *
 * A file image needs the session's machine and cwd, which `FileLinkHost` holds. Without one — an
 * archive decrypted in the page, with no daemon behind it — a file cannot be read, so it is left out
 * rather than drawn as a tile that can only ever fail; an inline image carries its own bytes and is
 * drawn either way.
 */
export function useGalleryImages(images: readonly TurnImage[]): GalleryImage[] {
  const host = useFileLinkHost();
  const out: GalleryImage[] = [];
  for (const image of images) {
    if (image.kind === "inline") {
      out.push({ key: image.key, name: image.name, source: { kind: "inline", mime: image.mime, base64: image.base64 } });
      continue;
    }
    if (host === undefined) continue;
    const path = resolveFilePath({ path: image.path }, host.scope);
    const mime = path === undefined ? undefined : imageMimeType(path);
    if (path === undefined || mime === undefined) continue;
    out.push({
      key: image.key,
      name: image.name,
      machineName: host.machineName,
      source: { kind: "file", machineId: host.machineId, path, mime },
    });
  }
  return out;
}

/** The turn's generated images, as a strip of thumbnails sharing one lightbox. */
function TurnImagesSection({ round }: TurnSummarySectionProps) {
  const t = useT();
  const images = useGalleryImages(round.images);
  if (images.length === 0) return null;
  return (
    <section data-turn-summary-section="images" aria-label={t("session.images.stripLabel")} className="flex flex-col gap-1.5">
      <h3 className="text-xs font-medium text-muted-foreground">
        {t("session.images.stripHeading", { count: images.length })}
      </h3>
      <ImageStrip images={images} label={t("session.images.stripLabel")} />
    </section>
  );
}

/** Every section, in draw order. Add yours here; see the header. */
export const TURN_SUMMARY_SECTIONS: readonly TurnSummarySection[] = [
  { id: "edits", order: 10, Component: TurnEditsCard },
  { id: "images", order: 20, Component: TurnImagesSection },
  { id: "subagents", order: 30, Component: TurnSubagentsSection },
];

/**
 * The area itself.
 *
 * Each section decides for itself whether it draws, so the wrapper cannot know in advance whether it
 * will be empty; `empty:hidden` hides the box — padding and all — when every section returned
 * `null`, which is what keeps an ordinary turn unchanged.
 */
export function TurnSummary(props: TurnSummarySectionProps) {
  const sections = [...TURN_SUMMARY_SECTIONS].sort((a, b) => a.order - b.order);
  return (
    <div data-turn-summary="" className="mt-2 flex flex-col gap-3 px-1 empty:hidden">
      {sections.map(({ id, Component }) => (
        <Fragment key={id}>
          <Component {...props} />
        </Fragment>
      ))}
    </div>
  );
}
