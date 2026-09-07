import { withStudioWorkspace } from "./studioWorkspaceFixture.js";
/**
 * A deterministic Asset Studio back end for the scenario page.
 *
 * # Why a scenario needs one at all
 *
 * `pluginPane.ts` grants a real, sandboxed `<iframe src="/asset-studio.html">` the moment a
 * machine's roster says the plugin is enabled, and the document inside it is the *product* entry
 * point: `entry.tsx` waits for the handshake, builds a `CadreStudioApi` and renders `StudioApp`.
 * Everything that frame then asks for goes out over the bridge and lands on
 * `plugins/hostRuntime.ts`'s seam -- which the scenario page has never installed, so every call
 * fails and the studio renders its error strip instead of a project. A scenario that could show
 * the tab existing but not the studio working is exactly the gap `plugin-editor.spec.ts` is now
 * closing, so this file installs the **real** seam (`setPluginHostRuntime`) and the **real**
 * method table (`registerAssetStudioBridge`) over an in-page store.
 *
 * Nothing here is a second implementation of the bridge, the allowlist, the write gate or the
 * payload shapes. The only thing replaced is what a daemon would have answered.
 *
 * What CADRE's scenario needs is the *open* path -- readiness, the project list, the project, its
 * previews -- plus the two writes the studio performs on its own without a user touching anything
 * (`createProject` when the list is empty and `saveCanvas` when stored data is normalized). Those are implemented; every other method
 * answers with a protocol-valid `NOT_IMPLEMENTED` error payload, which is a shape the studio
 * already knows how to render and is honest about what this fixture is.
 *
 * The base project is "Knight Motion Set / 骑士动作集", with two
 * versions, its two nodes, its edge and its operation log -- and the deterministic SVG sprite-sheet
 * generator behind them, so the studio has real pixels to draw rather than empty frames.
 *
 * # The bytes are SVG, and the mime says so
 *
 * Every timestamp on the base project is derived from {@link FIXTURE_EPOCH} rather than from
 * `Date.now()`, and every revision is a counter, so two screenshots of the same scenario are the
 * same picture. Download tokens are the one exception and are deliberately so: a capability is
 * ephemeral by definition, nothing renders one, and it is not part of the project document.
 */

import { registerAssetStudioBridge } from "../plugins/assetStudioBridge.js";
import type { DownloadTokenMsg } from "../plugins/assetStudioContract.js";
import type { AssetStudioDownloadResult, AssetStudioUploadRequest } from "../plugins/assetStudioTransfers.js";
import { setPluginHostRuntime, type PluginHostRuntime } from "../plugins/hostRuntime.js";
import type {
  AnimationSpec,
  AssetCanvasDocument,
  AssetStudioProject,
  AssetStudioProjectSummary,
  AssetVersion,
} from "@cadre/asset-studio-plugin/browser";

/** The project the scenario opens on. Exported so a spec asserts the name rather than retyping it. */
export const ASSET_STUDIO_FIXTURE_PROJECT_NAME = "Knight Motion Set / 骑士动作集";

/** The base project's stable id. */
export const ASSET_STUDIO_FIXTURE_PROJECT_ID = "proj-demo-fluxsprite";

/**
 * The instant every timestamp on the base project is measured from.
 *
 * A fixed point rather than `Date.now()`: the studio renders `createdAt`/`updatedAt` in its details
 * dialog, and a fixture whose clock moves is a screenshot that never matches itself.
 */
export const FIXTURE_EPOCH = Date.parse("2026-01-15T09:00:00.000Z");

/** The SVG bytes are what they say they are. `AssetMime` is an open enum, so this is a legal member. */
const FIXTURE_MIME = "image/svg+xml" as unknown as AssetVersion["mime"];

/** One frame's edge, in the generated sheet and in the version metadata that describes it. */
const FRAME_EDGE = 160;

function at(offsetMs: number): string {
  return new Date(FIXTURE_EPOCH + offsetMs).toISOString();
}

/**
 * One deterministic sprite sheet for the scenario.
 *
 * Returns the SVG markup rather than the original's `data:` URL, because these bytes have to travel
 * the real preview path: token, host redemption, `Blob`, object URL. Every frame is a pure function
 * of its index, so the sheet is byte-identical across runs.
 */
function spriteSheetSvg(columns: number, rows: number): string {
  const width = columns * FRAME_EDGE;
  const height = rows * FRAME_EDGE;
  const count = columns * rows;
  const frames = Array.from({ length: count }, (_, index) => {
    const col = index % columns;
    const row = Math.floor(index / columns);
    const x = col * FRAME_EDGE;
    const y = row * FRAME_EDGE;
    const phase = (index / count) * Math.PI * 2;
    const cx = x + 80 + Math.sin(phase) * 18;
    const cy = y + 82 + Math.abs(Math.cos(phase)) * 8;
    return `<g clip-path="url(#frame-${index})"><g transform="translate(${cx} ${cy})">`
      + `<ellipse cy="52" rx="34" ry="7" fill="#8d80bb" opacity=".25"/>`
      + `<path d="M-38 48Q-30 10-27-20Q-17-52 0-58Q20-53 29-20Q32 12 39 48Z" fill="#5f45c7"/>`
      + `<circle cy="-43" r="27" fill="#f4c7a1"/>`
      + `<path d="M-28-45Q-18-76 6-70Q34-60 26-39Q10-56-28-45Z" fill="#262237"/>`
      + `<circle cx="-9" cy="-42" r="2.8"/><circle cx="9" cy="-42" r="2.8"/>`
      + `<path d="M-11-23Q0-15 11-23" fill="none" stroke="#b96566" stroke-width="3"/>`
      + `<path d="M-32-1L-52 ${12 + Math.sin(phase) * 12}M32-1L52 ${12 - Math.sin(phase) * 12}"`
      + ` stroke="#f4c7a1" stroke-width="12" stroke-linecap="round"/>`
      + `<path d="M-15 44L-18 ${67 + Math.cos(phase) * 10}M15 44L18 ${67 - Math.cos(phase) * 10}"`
      + ` stroke="#30334d" stroke-width="13" stroke-linecap="round"/>`
      + `</g></g>`;
  }).join("");
  const clips = Array.from({ length: count }, (_, index) =>
    `<clipPath id="frame-${index}"><rect x="${(index % columns) * FRAME_EDGE}"`
    + ` y="${Math.floor(index / columns) * FRAME_EDGE}" width="${FRAME_EDGE}" height="${FRAME_EDGE}"/></clipPath>`,
  ).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"`
    + ` viewBox="0 0 ${width} ${height}"><defs>${clips}</defs>${frames}</svg>`;
}

const SOURCE_VERSION_ID = "ver-source-0001";
const GENERATED_VERSION_ID = "ver-generated-0001";

/** `versionId` -> the SVG this fixture will hand back when a token for it is redeemed. */
const SHEETS = new Map<string, string>([
  [SOURCE_VERSION_ID, spriteSheetSvg(1, 1)],
  [GENERATED_VERSION_ID, spriteSheetSvg(4, 2)],
]);

const ANIMATION_SPEC: AnimationSpec = {
  style: "pixel",
  frameCount: 8,
  columns: 4,
  rows: 2,
  fps: 12,
  loop: true,
  action: "idle",
  direction: "front",
  keyframeControl: true,
  whitespace: 12,
  centered: true,
  backgroundRemoval: "standard",
};

const IDLE_PROMPT = "A calm breathing idle with a subtle cape sway and grounded silhouette.";

/** The base scenario project. Previews are minted per version when the studio reads it. */
function baseProject(): AssetStudioProject {
  return {
    formatVersion: 1,
    id: ASSET_STUDIO_FIXTURE_PROJECT_ID,
    name: ASSET_STUDIO_FIXTURE_PROJECT_NAME,
    revision: "rev-fixture-1",
    archived: false,
    createdAt: at(-3_600_000),
    updatedAt: at(0),
    acceptedVersionId: GENERATED_VERSION_ID,
    canvas: {
      revision: "rev-fixture-1",
      viewport: { x: 38, y: 88, zoom: 0.78 },
      background: "dots",
      updatedAt: at(0),
      nodes: [
        {
          id: "node-source", assetId: "asset-knight", versionId: SOURCE_VERSION_ID,
          label: "Knight reference", kind: "image", position: { x: 90, y: 150 },
          width: 300, height: 230, visible: true, locked: false, order: 0,
        },
        {
          id: "node-animation", assetId: "asset-knight", versionId: GENERATED_VERSION_ID,
          label: "front · idle · 8 frames", kind: "animation", position: { x: 530, y: 150 },
          width: 300, height: 230, visible: true, locked: false, order: 1,
        },
      ],
      edges: [{ id: "edge-source-animation", source: "node-source", target: "node-animation" }],
    },
    versions: {
      [SOURCE_VERSION_ID]: {
        id: SOURCE_VERSION_ID, assetId: "asset-knight", kind: "source",
        file: `assets/asset-knight/${SOURCE_VERSION_ID}.svg`, mime: FIXTURE_MIME,
        width: FRAME_EDGE, height: FRAME_EDGE, sha256: "source-sha",
        createdAt: at(-3_600_000),
      },
      [GENERATED_VERSION_ID]: {
        id: GENERATED_VERSION_ID, assetId: "asset-knight", parentVersionId: SOURCE_VERSION_ID,
        kind: "spritesheet", file: `assets/asset-knight/${GENERATED_VERSION_ID}.svg`, mime: FIXTURE_MIME,
        width: 4 * FRAME_EDGE, height: 2 * FRAME_EDGE, frameWidth: FRAME_EDGE, frameHeight: FRAME_EDGE,
        sha256: "generated-sha", prompt: IDLE_PROMPT, compiledPrompt: "fixture", spec: ANIMATION_SPEC,
        createdAt: at(-480_000),
      },
    },
    operations: [
      {
        id: "op-fixture-1", kind: "generate", status: "completed",
        projectId: ASSET_STUDIO_FIXTURE_PROJECT_ID, sourceVersionId: SOURCE_VERSION_ID,
        resultVersionId: GENERATED_VERSION_ID, prompt: IDLE_PROMPT, spec: ANIMATION_SPEC,
        createdAt: at(-480_000), startedAt: at(-470_000), finishedAt: at(-450_000),
      },
      {
        id: "op-fixture-export", kind: "export", status: "completed",
        projectId: ASSET_STUDIO_FIXTURE_PROJECT_ID, sourceVersionId: GENERATED_VERSION_ID,
        createdAt: at(-520_000), startedAt: at(-519_000), finishedAt: at(-518_000),
      },
    ],
  };
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function summarize(project: AssetStudioProject): AssetStudioProjectSummary {
  return {
    id: project.id,
    name: project.name,
    revision: project.revision,
    archived: project.archived,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    ...(project.acceptedVersionId === undefined ? {} : { currentVersionId: project.acceptedVersionId }),
    nodeCount: project.canvas.nodes.length,
  };
}

/**
 * What a spec may read about what the frame did.
 *
 * Deliberately three facts and no objects: a handle that exposed the project store would let a test
 * assert against the fixture instead of against the studio, which is the thing worth knowing.
 */
export interface AssetStudioFixtureHandle {
  /** Every method that reached the runtime seam, in order. Includes `upload` and `download`. */
  readonly calls: readonly string[];
  /**
   * The machine each of those calls was addressed to, in the same order -- the `machineId` of the
   * bridge identity the pane minted. What distinguishes a remote session's studio from a local
   * one's is exactly this field, and nothing else the fixture can see.
   */
  readonly machines: readonly string[];
  /**
   * How many times the seam handed bytes back over the bridge's binary result -- one per preview
   * the frame hydrated.
   *
   * Counting *downloads* rather than object URLs is the honest measure now: the fixture mints no
   * URLs at all, because the frame creates them in its own document from the bytes it was given.
   * A `blob:` in this page is precisely the defect this counter's predecessor could not see.
   */
  readonly binaryDownloads: number;
}

declare global {
  interface Window {
    /** Published by {@link installAssetStudioFixture}; absent in every scenario that does not. */
    __cadreAssetStudioFixture?: AssetStudioFixtureHandle;
  }
}

interface InstalledFixture {
  dispose(): void;
}

let installed: InstalledFixture | undefined;

/**
 * Install the fixture's runtime and Asset Studio's real method table, and publish the handle.
 *
 * Idempotent for one page: a second call while one is installed is a no-op that returns the same
 * disposer, so a scenario re-render cannot leave two runtimes fighting over the seam. A reload
 * re-evaluates this module and starts clean.
 *
 * Called from `registry.tsx` while the scenario tree is being built, which is long before any frame
 * exists: a plugin pane is only created when the header action is clicked or a persisted layout is
 * restored, and both happen after the render this runs inside.
 */
export function installAssetStudioFixture(): () => void {
  if (installed !== undefined) return () => installed?.dispose();

  const projects = new Map<string, AssetStudioProject>();
  const seeded = baseProject();
  projects.set(seeded.id, seeded);
  /** Minted tokens, mapped to the version whose bytes they authorize. */
  const tokens = new Map<string, string>();
  const calls: string[] = [];
  const machines: string[] = [];
  /** How many times the seam redeemed a token for bytes -- one per preview the frame hydrated. */
  let binaryDownloads = 0;
  let revisionCounter = 1;
  let tokenCounter = 0;
  let projectCounter = 0;

  const touch = (project: AssetStudioProject): AssetStudioProject => {
    revisionCounter += 1;
    project.revision = `rev-fixture-${revisionCounter}`;
    project.canvas.revision = project.revision;
    project.updatedAt = at(revisionCounter * 1_000);
    project.canvas.updatedAt = project.updatedAt;
    return project;
  };

  const bytesFor = (versionId: string): Uint8Array | undefined => {
    const svg = SHEETS.get(versionId);
    return svg === undefined ? undefined : new TextEncoder().encode(svg);
  };

  const mintToken = (versionId: string): DownloadTokenMsg | undefined => {
    const bytes = bytesFor(versionId);
    if (bytes === undefined) return undefined;
    tokenCounter += 1;
    const token = tokenCounter.toString(16).padStart(32, "0");
    tokens.set(token, versionId);
    return {
      token,
      // A capability expires; nothing renders this, so it is the one wall-clock field.
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      filename: `${versionId}.svg`,
      mime: FIXTURE_MIME,
      byteLength: bytes.byteLength,
    };
  };

  // The daemon's envelope: the studio's own vocabulary, which its UI matches on.
  const ok = (value: unknown) => ({ ok: true, value });
  const refuse = (code: string, message: string, recoverable = false) => ({ ok: false, error: { code, message, recoverable } });

  const call = async (identity: unknown, method: string, params?: unknown): Promise<unknown> => {
    calls.push(method);
    machines.push((identity as { machineId?: string }).machineId ?? "");
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "readiness":
        return ok({ ready: true, provider: "deterministic", model: "local-fixture-v1" });
      case "listProjects": {
        const includeArchived = p.includeArchived === true;
        return ok([...projects.values()].filter((project) => includeArchived || !project.archived).map(summarize));
      }
      case "getProject": {
        const project = projects.get(String(p.projectId));
        if (project === undefined) return refuse("NOT_FOUND", "No such project in this fixture.");
        const previews: Record<string, DownloadTokenMsg> = {};
        for (const versionId of Object.keys(project.versions)) {
          const token = mintToken(versionId);
          if (token !== undefined) previews[versionId] = token;
        }
        return ok({ project: clone(project), previews });
      }
      case "createProject": {
        projectCounter += 1;
        const project: AssetStudioProject = {
          ...baseProject(),
          id: `proj-fixture-${projectCounter}`,
          name: String(p.name ?? "Untitled"),
          canvas: {
            revision: "rev-fixture-1", viewport: { x: 0, y: 0, zoom: 1 }, background: "dots",
            updatedAt: at(0), nodes: [], edges: [],
          },
          versions: {},
          operations: [],
        };
        delete project.acceptedVersionId;
        projects.set(project.id, project);
        return ok(clone(touch(project)));
      }
      case "saveCanvas": {
        const project = projects.get(String(p.projectId));
        if (project === undefined) return refuse("NOT_FOUND", "No such project in this fixture.");
        if (project.revision !== p.expectedRevision) {
          return refuse("REVISION_CONFLICT", "This project changed in another view. Refresh before saving.", true);
        }
        project.canvas = clone(p.canvas as AssetCanvasDocument);
        return ok(clone(touch(project)));
      }
      case "downloadToken": {
        const token = mintToken(String(p.versionId));
        return token === undefined ? refuse("NOT_FOUND", "No bytes for that version in this fixture.") : ok(token);
      }
      case "startOperation":
      case "createAsset":
      case "editAsset":
      case "getOperation":
      case "cancelOperation":
        return refuse("NOT_IMPLEMENTED", "This fixture does not run operations.");
      case "export":
      case "exportPack":
        return refuse("NOT_IMPLEMENTED", "This fixture does not export.");
      default:
        return refuse("NOT_IMPLEMENTED", `"${method}" is not part of this fixture.`);
    }
  };

  const runtime: PluginHostRuntime = {
    // Always writable: the scenario's point is to drive the studio; the role rule has its own tests.
    canWrite(): boolean {
      return true;
    },
    call,
    async upload(_identity: unknown, request: AssetStudioUploadRequest, bytes: Uint8Array): Promise<unknown> {
      calls.push("upload");
      void request;
      void bytes;
      return refuse("NOT_IMPLEMENTED", "This fixture does not accept uploads.");
    },
    async download(_identity: unknown, token: DownloadTokenMsg): Promise<AssetStudioDownloadResult> {
      calls.push("download");
      binaryDownloads += 1;
      const versionId = tokens.get(token.token);
      const bytes = versionId === undefined ? undefined : bytesFor(versionId);
      // As the real transfers path has it: an unredeemable token is a throw the bridge collapses.
      if (bytes === undefined) throw new Error("this download token is not one the fixture minted");
      return { filename: token.filename, mime: token.mime, bytes };
    },
    sendInput(_identity: unknown, text: string): boolean {
      calls.push(`sendInput:${text}`);
      return true;
    },
  };

  const uninstall = setPluginHostRuntime(withStudioWorkspace(runtime));
  const unregister = registerAssetStudioBridge();

  window.__cadreAssetStudioFixture = Object.freeze({
    get calls(): readonly string[] {
      return [...calls];
    },
    get machines(): readonly string[] {
      return [...machines];
    },
    get binaryDownloads(): number {
      return binaryDownloads;
    },
  });

  let disposed = false;
  installed = {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      // The seam first, so a bridge call racing the teardown finds none and refuses -- the order
      // `installPluginHost` gives and the reason it gives for it.
      uninstall();
      unregister();
      // Nothing to revoke: every preview URL lives in the plugin frame's own document, and that
      // document's destruction reclaims it. See `plugins/assetStudio/api.ts`.
      if (window.__cadreAssetStudioFixture !== undefined) delete window.__cadreAssetStudioFixture;
      installed = undefined;
    },
  };
  return () => installed?.dispose();
}

/** Test hook: tear down whatever is installed, so one case cannot leak into the next. */
export function resetAssetStudioFixture(): void {
  installed?.dispose();
}
