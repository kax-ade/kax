/**
 * The frame half of Asset Viewer 3D: a sidebar of the workspace's glTF/GLB files and a three.js
 * viewport that renders whichever one is selected, fed entirely over CADRE's MessagePort bridge.
 *
 * The document runs in a `sandbox="allow-scripts"` iframe with an opaque origin under a CSP whose
 * `connect-src` has no `blob:`, so it can fetch nothing: three.js is inlined by the build, every
 * model arrives as a transferred `ArrayBuffer` (`viewer.read`), and a `.gltf` file's external
 * buffers and images are read the same way and handed to the loader as `data:` URLs through a
 * `LoadingManager` URL modifier. GLB needs none of that and is the fast path.
 *
 * Rendering is on demand -- a frame is drawn when the camera, the size, the theme or the model
 * changes -- so an open tab costs nothing while nobody is looking at it.
 */
import {
  ACESFilmicToneMapping, AxesHelper, Box3, Color, DirectionalLight, GridHelper, HemisphereLight,
  LoadingManager, Mesh, PMREMGenerator, PerspectiveCamera, Scene, Vector3, WebGLRenderer,
  type BufferGeometry, type Group, type Material, type Object3D, type SkinnedMesh, type Texture, type WebGLRenderTarget,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { CadreBridge } from "@cadre/plugin-frame-runtime";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import {
  MAX_MODEL_RESOURCES, MAX_MODEL_TOTAL_BYTES, VIEWER_LIST, VIEWER_READ, VIEWER_READ_RESOURCE, VIEWER_RENDERED, VIEWER_THEME,
  collectGltfExternalUris, gltfJsonOf, isGlb, isViewerRefusal, requiredUnsupportedExtensions,
  type ViewerFile, type ViewerList, type ViewerReadPayload, type ViewerRendered, type ViewerStrings, type ViewerTheme,
} from "./contract.js";

/**
 * GLTFLoader picks `ImageBitmapLoader` wherever `createImageBitmap` exists, and that loader reads an
 * image with `fetch()`. An image embedded in a model's buffer is handed to it as a `blob:` URL the
 * loader minted itself -- and this frame's CSP allows `blob:` for `img-src` but not `connect-src`, so
 * the fetch is refused and a perfectly ordinary textured GLB fails on Chromium (WebView2, headless).
 * Without the global, GLTFLoader falls back to `TextureLoader`, which paints through an `<img>` that
 * the policy does allow, for `blob:` and `data:` alike. Decoding moves to the main thread, which a
 * viewer of one model at a time can afford; the alternative is a loader path that cannot work here.
 */
(globalThis as { createImageBitmap?: unknown }).createImageBitmap = undefined;

const THEME_POLL_MS = 2000;
/** How long one bridge call waits: a read may be a 32 MiB model over a relay. */
const CALL_TIMEOUT_MS = 90_000;

/** The reader chose another model (or closed the tab) while this load was still waiting on the bridge. */
class StaleLoad extends Error {
  constructor() {
    super("stale load");
    this.name = "StaleLoad";
  }
}

/** English until the host's first `viewer.list` answers with its own catalogue. */
const DEFAULT_STRINGS: ViewerStrings = {
  title: "Models",
  empty: "No .glb or .gltf files in this workspace.",
  refresh: "Refresh",
  grid: "Grid",
  axes: "Axes",
  loading: "Loading…",
  truncated: "The scan stopped early; some files may be missing.",
  tooLarge: "This model is larger than the viewer will load.",
  unsupported: "This model needs a decoder the viewer does not ship",
  noWebgl: "WebGL is not available here, so the model cannot be drawn.",
  meshes: "meshes",
  triangles: "triangles",
  materials: "materials",
  textures: "textures",
  size: "size",
};

const LIGHT = { bg: 0xf5f5f7, gridCenter: 0xb0b0b8, grid: 0xd8d8de };
const DARK = { bg: 0x16161a, gridCenter: 0x4a4a55, grid: 0x2e2e36 };

const STYLE = `
:root { color-scheme: light dark; }
html, body, #root { margin: 0; width: 100%; height: 100%; overflow: hidden; }
.viewer { display: flex; width: 100%; height: 100%; font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
  color: #1d1d1f; background: #f5f5f7; user-select: none; -webkit-user-select: none; }
.viewer.dark { color: #f2f2f5; background: #16161a; }
.side { width: 240px; flex: none; display: flex; flex-direction: column; border-right: 1px solid rgba(0,0,0,.12); background: #fbfbfc; min-width: 0; }
.viewer.dark .side { border-color: rgba(255,255,255,.12); background: #1e1e23; }
.side-head { display: flex; align-items: center; justify-content: space-between; padding: 8px 10px; font-weight: 600; }
.side-head button, .bar button { font: inherit; padding: 3px 9px; border-radius: 6px; border: 1px solid rgba(0,0,0,.18); background: transparent; color: inherit; cursor: pointer; }
.viewer.dark .side-head button, .viewer.dark .bar button { border-color: rgba(255,255,255,.22); }
.side-head button:hover, .bar button:hover { background: rgba(0,0,0,.06); }
.viewer.dark .side-head button:hover, .viewer.dark .bar button:hover { background: rgba(255,255,255,.08); }
.list { flex: 1; overflow: auto; margin: 0; padding: 0 6px 8px; list-style: none; }
.list li { padding: 5px 8px; border-radius: 6px; cursor: pointer; overflow-wrap: anywhere; }
.list li:hover { background: rgba(0,0,0,.06); }
.viewer.dark .list li:hover { background: rgba(255,255,255,.08); }
.list li[aria-selected="true"] { background: #2368c4; color: #fff; }
.list li .kind { float: right; margin-left: 6px; font-size: 10px; opacity: .7; text-transform: uppercase; }
.note { padding: 8px 12px; opacity: .7; }
.main { flex: 1; display: flex; flex-direction: column; min-width: 0; }
.bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; padding: 6px 10px; border-bottom: 1px solid rgba(0,0,0,.12); }
.viewer.dark .bar { border-color: rgba(255,255,255,.12); }
.bar label { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; }
.stats { margin-left: auto; opacity: .75; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.stage { position: relative; flex: 1; min-height: 0; }
.stage canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; touch-action: none; }
.status { position: absolute; left: 12px; bottom: 12px; max-width: calc(100% - 24px); padding: 6px 10px; border-radius: 8px;
  background: rgba(255,255,255,.9); color: #1d1d1f; box-shadow: 0 2px 8px rgba(0,0,0,.15); overflow-wrap: anywhere; }
.viewer.dark .status { background: rgba(40,40,46,.92); color: #f2f2f5; }
.status.error { color: #b8323d; }
.viewer.dark .status.error { color: #ff7b86; }
`;

interface Stats { meshes: number; triangles: number; materials: number; textures: number; size: Vector3 }

interface Gl {
  renderer: WebGLRenderer;
  scene: Scene;
  camera: PerspectiveCamera;
  controls: OrbitControls;
  grid: GridHelper;
  axes: AxesHelper;
  pmrem: PMREMGenerator;
  environment: WebGLRenderTarget;
}

function isReadPayload(value: unknown): value is ViewerReadPayload {
  return typeof value === "object" && value !== null && (value as { bytes?: unknown }).bytes instanceof ArrayBuffer;
}

function dataUrl(bytes: ArrayBuffer, mime: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("could not encode a resource"));
    reader.readAsDataURL(new Blob([bytes], { type: mime }));
  });
}

function mimeOf(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  return "application/octet-stream";
}

/** Free everything a loaded scene holds on the GPU: geometries and materials of meshes, lines and points alike, their textures, and any skeletons. */
function disposeObject(root: Object3D): void {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  root.traverse((node) => {
    const renderable = node as Object3D & { geometry?: BufferGeometry; material?: Material | Material[] };
    if ((node as SkinnedMesh).isSkinnedMesh) (node as SkinnedMesh).skeleton.dispose();
    if (renderable.geometry) geometries.add(renderable.geometry);
    if (renderable.material) {
      for (const material of Array.isArray(renderable.material) ? renderable.material : [renderable.material]) materials.add(material);
    }
  });
  for (const geometry of geometries) geometry.dispose();
  for (const material of materials) {
    for (const value of Object.values(material)) {
      if ((value as Texture | null)?.isTexture) (value as Texture).dispose();
    }
    material.dispose();
  }
}

function measure(root: Object3D): Stats {
  let meshes = 0;
  let triangles = 0;
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  root.traverse((node) => {
    if (!(node instanceof Mesh)) return;
    meshes += 1;
    const geometry = node.geometry;
    const count = geometry.index ? geometry.index.count : geometry.getAttribute("position")?.count ?? 0;
    triangles += Math.floor(count / 3);
    for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
      materials.add(material as Material);
      for (const value of Object.values(material)) {
        if ((value as Texture | null)?.isTexture) textures.add(value as Texture);
      }
    }
  });
  const size = new Box3().setFromObject(root).getSize(new Vector3());
  return { meshes, triangles, materials: materials.size, textures: textures.size, size };
}

/** The viewer: one DOM tree, one renderer, one poll loop, and the load pipeline. */
class Viewer {
  private readonly bridge = new CadreBridge({ label: "Asset Viewer 3D", callTimeoutMs: CALL_TIMEOUT_MS });
  private readonly root: HTMLElement;
  private readonly list: HTMLUListElement;
  private readonly note: HTMLDivElement;
  private readonly refresh: HTMLButtonElement;
  private readonly gridToggle: HTMLInputElement;
  private readonly axesToggle: HTMLInputElement;
  private readonly stats: HTMLSpanElement;
  private readonly stage: HTMLDivElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly status: HTMLDivElement;
  private readonly labels: { title: HTMLSpanElement; grid: HTMLSpanElement; axes: HTMLSpanElement };
  private gl: Gl | undefined;
  private strings: ViewerStrings = DEFAULT_STRINGS;
  private files: ViewerFile[] = [];
  private selected: ViewerFile | undefined;
  private model: Group | undefined;
  private dark = false;
  private gridSize = 10;
  private frameRequested = false;
  /** Run once, after the next frame is drawn: how a load reports "on screen" rather than "parsed". */
  private afterFrame: (() => void)[] = [];
  private loadCounter = 0;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private observer: ResizeObserver | undefined;
  private disposed = false;

  constructor(host: HTMLElement) {
    const style = document.createElement("style");
    style.textContent = STYLE;
    document.head.appendChild(style);

    this.root = document.createElement("div");
    this.root.className = "viewer";
    this.root.dataset.testid = "asset-viewer";

    const side = document.createElement("aside");
    side.className = "side";
    const head = document.createElement("div");
    head.className = "side-head";
    const title = document.createElement("span");
    this.refresh = document.createElement("button");
    this.refresh.type = "button";
    this.refresh.addEventListener("click", () => { void this.reload(); });
    head.append(title, this.refresh);
    this.list = document.createElement("ul");
    this.list.className = "list";
    this.list.setAttribute("role", "listbox");
    this.note = document.createElement("div");
    this.note.className = "note";
    this.note.hidden = true;
    side.append(head, this.list, this.note);

    const main = document.createElement("div");
    main.className = "main";
    const bar = document.createElement("div");
    bar.className = "bar";
    const toggle = (checked: boolean): [HTMLLabelElement, HTMLInputElement, HTMLSpanElement] => {
      const label = document.createElement("label");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = checked;
      const text = document.createElement("span");
      label.append(input, text);
      return [label, input, text];
    };
    const [gridLabel, gridInput, gridText] = toggle(true);
    const [axesLabel, axesInput, axesText] = toggle(false);
    this.gridToggle = gridInput;
    this.axesToggle = axesInput;
    gridInput.addEventListener("change", () => this.applyHelpers());
    axesInput.addEventListener("change", () => this.applyHelpers());
    this.stats = document.createElement("span");
    this.stats.className = "stats";
    this.stats.dataset.testid = "asset-viewer-stats";
    bar.append(gridLabel, axesLabel, this.stats);
    this.stage = document.createElement("div");
    this.stage.className = "stage";
    this.canvas = document.createElement("canvas");
    this.status = document.createElement("div");
    this.status.className = "status";
    this.status.hidden = true;
    this.stage.append(this.canvas, this.status);
    main.append(bar, this.stage);

    this.root.append(side, main);
    host.appendChild(this.root);
    this.labels = { title, grid: gridText, axes: axesText };
    this.applyStrings();
    this.initGl();
  }

  async start(): Promise<void> {
    await this.bridge.connect();
    if (this.disposed) return;
    await this.reload();
    if (this.disposed) return;
    this.pollTimer = setInterval(() => { void this.pollTheme(); }, THEME_POLL_MS);
  }

  dispose(): void {
    this.disposed = true;
    if (this.pollTimer !== undefined) clearInterval(this.pollTimer);
    this.observer?.disconnect();
    this.bridge.dispose();
    if (this.model) disposeObject(this.model);
    if (this.gl) {
      this.gl.controls.dispose();
      this.gl.grid.dispose();
      this.gl.axes.dispose();
      this.gl.environment.dispose();
      this.gl.pmrem.dispose();
      this.gl.renderer.dispose();
      this.gl.renderer.forceContextLoss();
    }
  }

  /** A renderer, or an honest note that there is none. Either way the list still works. */
  private initGl(): void {
    let renderer: WebGLRenderer;
    try {
      renderer = new WebGLRenderer({ canvas: this.canvas, antialias: true });
      if (!renderer.getContext()) throw new Error("no context");
    } catch {
      this.root.dataset.viewerGl = "unavailable";
      this.showStatus(this.strings.noWebgl, true);
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.toneMapping = ACESFilmicToneMapping;
    const scene = new Scene();
    const camera = new PerspectiveCamera(45, 1, 0.01, 1000);
    camera.position.set(3, 2, 4);
    const controls = new OrbitControls(camera, this.canvas);
    controls.enableDamping = false;
    controls.addEventListener("change", () => this.requestFrame());
    const pmrem = new PMREMGenerator(renderer);
    const room = new RoomEnvironment();
    const environment = pmrem.fromScene(room, 0.04);
    scene.environment = environment.texture;
    room.dispose();
    scene.add(new HemisphereLight(0xffffff, 0x777788, 0.6));
    const sun = new DirectionalLight(0xffffff, 1.2);
    sun.position.set(5, 8, 4);
    scene.add(sun);
    const grid = new GridHelper(this.gridSize, this.gridSize * 2, LIGHT.gridCenter, LIGHT.grid);
    const axes = new AxesHelper(1);
    scene.add(grid, axes);
    this.gl = { renderer, scene, camera, controls, grid, axes, pmrem, environment };
    this.applyTheme();
    this.applyHelpers();
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(this.stage);
    this.resize();
  }

  private resize(): void {
    if (!this.gl) return;
    const width = Math.max(1, this.stage.clientWidth);
    const height = Math.max(1, this.stage.clientHeight);
    this.gl.renderer.setSize(width, height, false);
    this.gl.camera.aspect = width / height;
    this.gl.camera.updateProjectionMatrix();
    this.requestFrame();
  }

  /** Coalesce every reason to redraw into one frame. */
  private requestFrame(): void {
    if (!this.gl || this.frameRequested || this.disposed) return;
    this.frameRequested = true;
    requestAnimationFrame(() => {
      this.frameRequested = false;
      if (!this.gl || this.disposed) return;
      this.gl.renderer.render(this.gl.scene, this.gl.camera);
      this.root.dataset.viewerReady = "1";
      for (const callback of this.afterFrame.splice(0)) callback();
    });
  }

  private async reload(): Promise<void> {
    this.refresh.disabled = true;
    try {
      const answer = await this.bridge.call(VIEWER_LIST);
      if (this.disposed) return;
      if (isViewerRefusal(answer)) throw new Error(answer.error);
      const list = answer as ViewerList;
      this.strings = { ...DEFAULT_STRINGS, ...list.strings };
      this.applyStrings();
      this.files = Array.isArray(list.files) ? list.files : [];
      this.setDark(list.dark === true);
      this.renderList();
      this.note.hidden = !(list.truncated === true || this.files.length === 0);
      this.note.textContent = this.files.length === 0 ? this.strings.empty : this.strings.truncated;
      this.root.dataset.viewerFiles = String(this.files.length);
      delete this.root.dataset.viewerError;
      const still = this.selected && this.files.find((file) => file.relative === this.selected!.relative);
      const next = still ?? this.files[0];
      if (next) await this.select(next);
      else this.clearModel();
      // No renderer: nothing will ever draw, so the list is what "ready" means here.
      if (!this.gl) this.root.dataset.viewerReady = "1";
      else this.requestFrame();
    } catch (error) {
      if (this.disposed) return;
      this.fail(error);
    } finally {
      this.refresh.disabled = false;
    }
  }

  private renderList(): void {
    this.list.replaceChildren();
    for (const file of this.files) {
      const item = document.createElement("li");
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(this.selected?.relative === file.relative));
      item.dataset.path = file.relative;
      item.title = file.relative;
      const kind = document.createElement("span");
      kind.className = "kind";
      kind.textContent = file.kind;
      item.append(document.createTextNode(file.relative), kind);
      item.addEventListener("click", () => { void this.select(file); });
      this.list.appendChild(item);
    }
  }

  private markSelected(): void {
    for (const item of this.list.children) {
      item.setAttribute("aria-selected", String((item as HTMLElement).dataset.path === this.selected?.relative));
    }
  }

  private async select(file: ViewerFile): Promise<void> {
    this.selected = file;
    this.markSelected();
    delete this.root.dataset.viewerModel;
    delete this.root.dataset.viewerError;
    if (!this.gl) {
      this.showStatus(this.strings.noWebgl, true);
      return;
    }
    const ticket = ++this.loadCounter;
    this.showStatus(`${this.strings.loading} ${file.relative}`, false);
    try {
      const gltf = await this.load(file, ticket);
      this.showModel(gltf.scene);
      this.status.hidden = true;
      this.root.dataset.viewerModel = file.relative;
      // Reported once the model is on screen, not once it parsed: the page's only view of the frame.
      this.afterFrame.push(() => this.report({ model: file.relative, ok: true }));
      this.requestFrame();
    } catch (error) {
      // A load the reader moved on from, or a viewer that closed: nothing to show, nothing to say.
      if (error instanceof StaleLoad || this.disposed) return;
      this.clearModel();
      this.fail(error);
      this.report({ model: file.relative, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Throw if the reader chose another model (or closed the tab) while `ticket`'s load was waiting. */
  private ensureCurrent(ticket: number): void {
    if (this.disposed || ticket !== this.loadCounter) throw new StaleLoad();
  }

  private async readBytes(method: string, params: unknown): Promise<ViewerReadPayload> {
    const answer = await this.bridge.call(method, params);
    if (isViewerRefusal(answer)) throw new Error(answer.error);
    if (!isReadPayload(answer)) throw new Error("the host answered a read with no bytes");
    return answer;
  }

  private async load(file: ViewerFile, ticket: number): Promise<GLTF> {
    const payload = await this.readBytes(VIEWER_READ, { path: file.relative });
    this.ensureCurrent(ticket);
    const bytes = payload.bytes;
    let json: unknown;
    try {
      json = gltfJsonOf(bytes);
    } catch {
      throw new Error("this file is not a glTF document");
    }
    const unsupported = requiredUnsupportedExtensions(json);
    if (unsupported.length > 0) throw new Error(`${this.strings.unsupported}: ${unsupported.join(", ")}`);
    // Every external buffer and image the document names, over the bridge and into a `data:` URL
    // the loader can use without a fetch. Bounded in count and in total bytes; a model past either
    // is refused whole rather than half-loaded.
    const uris = collectGltfExternalUris(json);
    if (uris.length > MAX_MODEL_RESOURCES) throw new Error(`this model references too many files (${uris.length})`);
    const resources = new Map<string, string>();
    let total = bytes.byteLength;
    for (const uri of uris) {
      const resource = await this.readBytes(VIEWER_READ_RESOURCE, { model: file.relative, uri });
      this.ensureCurrent(ticket);
      total += resource.bytes.byteLength;
      if (total > MAX_MODEL_TOTAL_BYTES) throw new Error(this.strings.tooLarge);
      resources.set(uri, await dataUrl(resource.bytes, mimeOf(uri)));
    }
    const manager = new LoadingManager();
    // Only what was read above, plus what the loader minted itself: `data:` from the document, or
    // `blob:` for an image embedded in a buffer. Anything else is a URL this frame will not fetch.
    manager.setURLModifier((url) => {
      const mapped = resources.get(url);
      if (mapped !== undefined) return mapped;
      if (url.startsWith("data:") || url.startsWith("blob:")) return url;
      throw new Error(`this model points at a file the viewer will not fetch: ${url}`);
    });
    const loader = new GLTFLoader(manager);
    const gltf = await new Promise<GLTF>((resolve, reject) => {
      loader.parse(isGlb(bytes) ? bytes : new TextDecoder().decode(bytes), "", resolve, (error) => reject(error instanceof Error ? error : new Error(String(error))));
    });
    if (this.disposed || ticket !== this.loadCounter) {
      disposeObject(gltf.scene);
      throw new StaleLoad();
    }
    return gltf;
  }

  private report(report: ViewerRendered): void {
    void this.bridge.call(VIEWER_RENDERED, report).catch(() => undefined);
  }

  private showModel(model: Group): void {
    if (!this.gl) return;
    this.clearModel();
    const box = new Box3().setFromObject(model);
    const size = box.getSize(new Vector3());
    const center = box.getCenter(new Vector3());
    // Sit the model on the grid, centred on the origin, and fit the camera to its longest side.
    model.position.sub(center);
    model.position.y += size.y / 2;
    const extent = Math.max(size.x, size.y, size.z) || 1;
    // Fit the longest side into the narrower of the two fields of view: a tall, thin pane is
    // limited by its horizontal angle, and fitting the vertical one alone overflows it.
    const vertical = (this.gl.camera.fov * Math.PI) / 180;
    const horizontal = 2 * Math.atan(Math.tan(vertical / 2) * this.gl.camera.aspect);
    const distance = (extent / (2 * Math.tan(Math.min(vertical, horizontal) / 2))) * 1.4;
    this.gl.camera.near = Math.max(extent / 1000, 0.001);
    this.gl.camera.far = Math.max(extent * 100, 10);
    this.gl.camera.position.set(distance * 0.6, distance * 0.45, distance * 0.75);
    this.gl.camera.updateProjectionMatrix();
    this.gl.controls.target.set(0, size.y / 2, 0);
    this.gl.controls.update();
    this.gridSize = Math.max(2, Math.ceil(extent * 2));
    this.rebuildGrid();
    this.gl.axes.scale.setScalar(extent / 2);
    this.gl.scene.add(model);
    this.model = model;
    this.applyHelpers();
    const stats = measure(model);
    const dims = [stats.size.x, stats.size.y, stats.size.z].map((v) => (v >= 100 ? v.toFixed(0) : v.toFixed(2))).join(" × ");
    this.stats.textContent = [
      `${stats.meshes} ${this.strings.meshes}`,
      `${stats.triangles.toLocaleString()} ${this.strings.triangles}`,
      `${stats.materials} ${this.strings.materials}`,
      `${stats.textures} ${this.strings.textures}`,
      `${this.strings.size} ${dims}`,
    ].join(" · ");
    this.requestFrame();
  }

  private clearModel(): void {
    if (this.model && this.gl) {
      this.gl.scene.remove(this.model);
      disposeObject(this.model);
    }
    this.model = undefined;
    this.stats.textContent = "";
    this.requestFrame();
  }

  private applyHelpers(): void {
    if (!this.gl) return;
    this.gl.grid.visible = this.gridToggle.checked;
    this.gl.axes.visible = this.axesToggle.checked;
    this.requestFrame();
  }

  private async pollTheme(): Promise<void> {
    try {
      const theme = (await this.bridge.call(VIEWER_THEME)) as ViewerTheme;
      if (!this.disposed && theme && typeof theme.dark === "boolean") this.setDark(theme.dark);
    } catch {
      // A theme the host did not answer leaves the last one painted.
    }
  }

  private setDark(dark: boolean): void {
    if (dark === this.dark) return;
    this.dark = dark;
    this.applyTheme();
  }

  private applyTheme(): void {
    this.root.classList.toggle("dark", this.dark);
    if (!this.gl) return;
    this.gl.scene.background = new Color((this.dark ? DARK : LIGHT).bg);
    this.rebuildGrid();
    this.requestFrame();
  }

  /** A GridHelper's colours are baked into its geometry, so a new palette or size is a new grid. */
  private rebuildGrid(): void {
    if (!this.gl) return;
    const palette = this.dark ? DARK : LIGHT;
    this.gl.scene.remove(this.gl.grid);
    this.gl.grid.dispose();
    this.gl.grid = new GridHelper(this.gridSize, this.gridSize * 2, palette.gridCenter, palette.grid);
    this.gl.grid.visible = this.gridToggle.checked;
    this.gl.scene.add(this.gl.grid);
  }

  private applyStrings(): void {
    this.labels.title.textContent = this.strings.title;
    this.refresh.textContent = this.strings.refresh;
    this.labels.grid.textContent = this.strings.grid;
    this.labels.axes.textContent = this.strings.axes;
    if (this.root.dataset.viewerGl === "unavailable") this.showStatus(this.strings.noWebgl, true);
  }

  private showStatus(text: string, error: boolean): void {
    this.status.textContent = text;
    this.status.classList.toggle("error", error);
    this.status.hidden = false;
  }

  private fail(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.root.dataset.viewerError = message;
    this.showStatus(message, true);
  }
}

/** Mount the viewer into `root` and connect it to the host. Returns a disposer. */
export function mountAssetViewer(root: HTMLElement): () => void {
  const viewer = new Viewer(root);
  void viewer.start();
  return () => viewer.dispose();
}
