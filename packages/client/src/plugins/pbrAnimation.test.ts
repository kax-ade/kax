import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error plain ESM build helper, without a declaration file.
import { patchUpstream } from "../../scripts/plugin-frame-upstream.mjs";

// Execute the exact client and THREE engine shipped in the plugin tarball. Only the GPU,
// environment and model I/O are substituted; tracks, bindings and AnimationMixer stay real.
const requirePlugin = createRequire(createRequire(import.meta.url).resolve("@cadre/3d-previewer-plugin/browser"));
const clientSource = readFileSync(requirePlugin.resolve("pbr-render/client"), "utf8");
const engineSource = readFileSync(requirePlugin.resolve("pbr-render/assets/three.js"), "utf8");
type Disposable = { dispose(): void };
type Clip = { name: string; duration: number; tracks: unknown[] };
type Model = { position: { x: number; y: number; z: number }; animations: Clip[] };
type ThreeEngine = {
  Vector3: new () => unknown;
  Texture: new () => Disposable;
  BoxGeometry: new (x: number, y: number, z: number) => Disposable;
  MeshStandardMaterial: new () => Disposable;
  Mesh: new (geometry: Disposable, material: Disposable) => Model;
  NumberKeyframeTrack: new (path: string, times: number[], values: number[]) => unknown;
  AnimationClip: new (name: string, duration: number, tracks: unknown[]) => Clip;
  AnimationMixer: { prototype: { stopAllAction(): unknown; uncacheRoot(root: Model): void } };
};
type Viewer = HTMLDivElement & { _pbrCleanup?: () => void };
type Client = { renderFence(container: Viewer, spec: { model: string; locale?:string }): Promise<void> };
type PluginWindow = {
  __PBRRenderAssets__?: { THREE: ThreeEngine; [key: string]: unknown };
  __ModuleLoader__?: { load(module: { factory(require: unknown): Client }): void };
};
const browser = window as unknown as PluginWindow;
new Function("window", engineSource)(browser);
const realThree = browser.__PBRRenderAssets__!.THREE;
const viewers: Viewer[] = [];

class TestRenderer {
  domElement = document.createElement("canvas");
  loop: ((time: number) => void) | null = null;
  setSize = vi.fn();
  setPixelRatio() {}
  setAnimationLoop(callback: ((time: number) => void) | null) { this.loop = callback; }
  render = vi.fn();
  dispose = vi.fn();
}

function harness(format = "glb", animated = true, pending?: Promise<Model>) {
  const geometry = new realThree.BoxGeometry(1, 1, 1);
  const material = new realThree.MeshStandardMaterial();
  const root = new realThree.Mesh(geometry, material);
  const clips = animated ? [
    new realThree.AnimationClip("Travel", 1, [new realThree.NumberKeyframeTrack(".position[x]", [0, 1], [0, 10])]),
    new realThree.AnimationClip("", 1, [new realThree.NumberKeyframeTrack(".position[y]", [0, 1], [2, 12])]),
  ] : [];
  root.animations = clips;
  const gltfLoad = vi.fn(async () => ({ scene: pending ? await pending : root, animations: clips }));
  const fbxLoad = vi.fn(async () => pending ? await pending : root);
  const renderer = new TestRenderer();
  browser.__PBRRenderAssets__ = {
    THREE: {
      ...realThree,
      WebGLRenderer: class { constructor() { return renderer; } },
      PMREMGenerator: class {
        fromScene() { const texture = new realThree.Texture(); return { texture, dispose() { texture.dispose(); } }; }
        dispose() {}
      },
    } as ThreeEngine,
    GLTFLoader: class { loadAsync = gltfLoad; },
    FBXLoader: class { loadAsync = fbxLoad; },
    OrbitControls: class {
      target = new realThree.Vector3();
      update() {}
      dispose() {}
    },
    RoomEnvironment: class { dispose() {} },
  };
  let client!: Client;
  browser.__ModuleLoader__ = { load: ({ factory }) => { client = factory(() => undefined); } };
  new Function("window", patchUpstream("cadre.3d-previewer", clientSource))(browser);
  const container = document.createElement("div") as Viewer;
  document.body.appendChild(container);
  viewers.push(container);
  const ready = client.renderFence(container, { model: `/__cadre_pbr/model.${format}`, locale:"zh-CN" });
  const select = (label: string, value: string) => {
    const control = container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
    expect(control).not.toBeNull();
    control.value = value;
    control.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const toggle = () => container.querySelector<HTMLButtonElement>(".pbr-render-animation button")!.click();
  const frame = (time: number) => {
    expect(renderer.loop).not.toBeNull();
    renderer.loop!(time);
  };
  return { root, clips, geometry, material, gltfLoad, fbxLoad, renderer, container, ready, select, toggle, frame };
}

afterEach(() => {
  for (const viewer of viewers.splice(0)) {
    viewer._pbrCleanup?.();
    viewer.remove();
  }
  vi.restoreAllMocks();
  delete browser.__ModuleLoader__;
  delete browser.__PBRRenderAssets__;
});

describe("vendored PBR animation playback", () => {
  it.each(["glb", "gltf", "fbx"])("automatically plays the first %s clip and loops the actual model transform", async (format) => {
    const h = harness(format);
    await h.ready;
    expect(h.container.querySelector('[aria-label="Pause animation"]')).not.toBeNull();
    expect(h.container.querySelector<HTMLSelectElement>('[aria-label="Animation clip"]')!.value).toBe("0");
    expect(format === "fbx" ? h.fbxLoad : h.gltfLoad).toHaveBeenCalledOnce();
    h.frame(0);
    h.frame(100);
    expect(h.root.position.x).toBeCloseTo(1);
    for (let time = 200; time <= 1200; time += 100) h.frame(time);
    expect(h.root.position.x).toBeCloseTo(2);
    expect(h.root.position.y).toBe(0);
  });

  it("pauses without moving the model and resumes without counting the paused time", async () => {
    const h = harness();
    await h.ready;
    h.frame(0);
    h.frame(100);
    h.toggle();
    h.frame(5000);
    h.frame(5100);
    expect(h.root.position.x).toBeCloseTo(1);
    expect(h.container.querySelector('[aria-label="Play animation"]')).not.toBeNull();
    h.toggle();
    h.frame(10000);
    expect(h.root.position.x).toBeCloseTo(1);
    h.frame(10100);
    expect(h.root.position.x).toBeCloseTo(2);
  });

  it("changes clips at time zero, restores the old pose and retains pause and speed", async () => {
    const h = harness();
    await h.ready;
    h.frame(0);
    h.frame(100);
    h.select("Playback speed", "2");
    h.toggle();
    h.select("Animation clip", "1");
    expect(h.root.position.x).toBe(0);
    expect(h.root.position.y).toBe(2);
    expect(h.container.querySelector('[aria-label="Play animation"]')).not.toBeNull();
    expect(h.container.querySelector<HTMLOutputElement>('[aria-label="Animation time"]')!.dataset.time).toBe("0.000");
    expect(h.container.querySelector<HTMLSelectElement>('[aria-label="Playback speed"]')!.value).toBe("2");
    expect(h.container.querySelector<HTMLSelectElement>('[aria-label="Animation clip"]')!.selectedOptions[0].textContent).toBe("动画 2");
    h.frame(200);
    h.frame(300);
    expect(h.root.position.y).toBe(2);
    h.toggle();
    h.frame(400);
    h.frame(500);
    expect(h.root.position.y).toBeCloseTo(4);
  });

  it("applies every displayed playback speed to the real mixer", async () => {
    const h = harness();
    await h.ready;
    let expected = 0;
    for (const [index, speed] of [0.25, 0.5, 1, 1.5, 2].entries()) {
      h.select("Playback speed", String(speed));
      h.frame(index * 200);
      h.frame(index * 200 + 100);
      expected += speed;
      expect(h.root.position.x).toBeCloseTo(expected);
    }
  });

  it("caps a background-tab gap rather than jumping ahead in the clip", async () => {
    const h = harness();
    await h.ready;
    h.frame(0);
    h.frame(60000);
    expect(h.root.position.x).toBeCloseTo(1);
  });

  it("stops and uncaches the mixer and releases the model when the viewer closes", async () => {
    const stop = vi.spyOn(realThree.AnimationMixer.prototype, "stopAllAction");
    const uncache = vi.spyOn(realThree.AnimationMixer.prototype, "uncacheRoot");
    const h = harness();
    const geometryDispose = vi.spyOn(h.geometry, "dispose");
    const materialDispose = vi.spyOn(h.material, "dispose");
    await h.ready;
    h.frame(0);
    h.frame(100);
    h.container._pbrCleanup!();
    expect(stop).toHaveBeenCalledOnce();
    expect(uncache).toHaveBeenCalledWith(h.root);
    expect(h.renderer.loop).toBeNull();
    expect(h.renderer.dispose).toHaveBeenCalledOnce();
    expect(geometryDispose).toHaveBeenCalledOnce();
    expect(materialDispose).toHaveBeenCalledOnce();
    h.container._pbrCleanup!();
    expect(h.renderer.dispose).toHaveBeenCalledOnce();
  });

  it("keeps static models free of animation controls", async () => {
    const h = harness("glb", false);
    await h.ready;
    expect(h.container.querySelector(".pbr-render-animation")).toBeNull();
    h.frame(0);
    h.frame(100);
    expect(h.root.position.x).toBe(0);
    expect(h.renderer.render).toHaveBeenCalledTimes(2);
  });

  it("does not restart a viewer that closed while its model was still loading", async () => {
    let resolve!: (root: Model) => void;
    const pending = new Promise<Model>((done) => { resolve = done; });
    const h = harness("glb", true, pending);
    await vi.waitFor(() => expect(h.gltfLoad).toHaveBeenCalledOnce());
    h.container._pbrCleanup!();
    const geometryDispose = vi.spyOn(h.geometry, "dispose");
    resolve(h.root);
    await h.ready;
    expect(h.renderer.loop).toBeNull();
    expect(h.renderer.dispose).toHaveBeenCalledOnce();
    expect(geometryDispose).toHaveBeenCalledOnce();
    expect(h.container.querySelector(".pbr-render-animation")).toBeNull();
  });
});


/**
 * **A window-edge drag must cost one buffer reallocation per step, not two.** `renderer.setSize`
 * on an antialiased renderer at pixel ratio 2 reallocates a multisampled buffer of four times the
 * pane's pixels, so how often the vendored client calls it decides whether the desktop app follows
 * the mouse. The `0.1.0-cadre.1` client ran it synchronously from *both* a `window` resize listener
 * and a `ResizeObserver` on the container, with no check that the box had changed - measured on
 * the `buddy-3d-previewer-open` scenario as 3,175 ms of main thread blocked over a 40-step drag,
 * one task of 2,498 ms: the "app is not responsive while I resize it" report. `0.1.0-cadre.2` (#630)
 * dedupes on the measured size, and the same probe reads the previewer pane at the cost of a split
 * with no previewer in it. These pin that, so the next tarball bump cannot bring the stall back
 * unnoticed. jsdom has no `ResizeObserver`; a stand-in records the callback so a test can deliver
 * the same step through both sources, which is what a real drag does.
 */
describe("vendored PBR viewer resizing", () => {
  /** A container whose box the test controls; jsdom's own `clientWidth` is always 0. */
  function sized(container: HTMLElement, width: number, height: number): void {
    Object.defineProperty(container, "clientWidth", { value: width, configurable: true });
    Object.defineProperty(container, "clientHeight", { value: height, configurable: true });
  }

  /** The stand-in records what was observed too, so a client that stops observing the container is caught. */
  function observed(): { callbacks: ResizeObserverCallback[]; targets: Element[] } {
    const callbacks: ResizeObserverCallback[] = [];
    const targets: Element[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) { callbacks.push(callback); }
      observe(target: Element) { targets.push(target); }
      unobserve() {}
      disconnect() {}
    });
    return { callbacks, targets };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("resizes the renderer from either source alone, and once when both report one step", async () => {
    const { callbacks, targets } = observed();
    const h = harness("glb", false);
    await h.ready;
    expect(callbacks).toHaveLength(1);
    expect(targets).toContain(h.container);
    h.renderer.setSize.mockClear();

    // Each source on its own drives a resize - the dedupe must not have silenced one of them.
    sized(h.container, 900, 600);
    callbacks[0]!([], {} as ResizeObserver);
    expect(h.renderer.setSize).toHaveBeenCalledTimes(1);
    expect(h.renderer.setSize.mock.calls[0]![0]).toBe(900);
    sized(h.container, 880, 600);
    window.dispatchEvent(new Event("resize"));
    expect(h.renderer.setSize).toHaveBeenCalledTimes(2);
    expect(h.renderer.setSize.mock.calls[1]![0]).toBe(880);

    // Both reporting the same step, which is what a real drag delivers: one reallocation, not two.
    sized(h.container, 860, 600);
    callbacks[0]!([], {} as ResizeObserver);
    window.dispatchEvent(new Event("resize"));
    expect(h.renderer.setSize).toHaveBeenCalledTimes(3);

    // A step that changes only the height is a step: the dedupe keys on both dimensions.
    sized(h.container, 860, 560);
    window.dispatchEvent(new Event("resize"));
    expect(h.renderer.setSize).toHaveBeenCalledTimes(4);
  });

  it("does not resize the renderer when the box has not changed", async () => {
    const { callbacks } = observed();
    const h = harness("glb", false);
    await h.ready;
    sized(h.container, 640, 480);
    window.dispatchEvent(new Event("resize"));
    const calls = h.renderer.setSize.mock.calls.length;

    // The observer fires again for the same box - a sibling's scrollbar toggling, say.
    callbacks[0]!([], {} as ResizeObserver);
    window.dispatchEvent(new Event("resize"));
    expect(h.renderer.setSize.mock.calls.length).toBe(calls);
  });

  it("resizes once per distinct step of a forty-step drag", async () => {
    const { callbacks } = observed();
    const h = harness("glb", false);
    await h.ready;
    h.renderer.setSize.mockClear();
    for (let step = 1; step <= 40; step += 1) {
      sized(h.container, 1000 - step * 10, 700 - step * 5);
      callbacks[0]!([], {} as ResizeObserver);
      window.dispatchEvent(new Event("resize"));
    }
    expect(h.renderer.setSize).toHaveBeenCalledTimes(40);
  });
});
