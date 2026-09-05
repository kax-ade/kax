/** Original, deterministic, self-contained GLBs for reviewing the animation player offline. */

export const PBR_ANIMATION_EXAMPLES = [
  {
    path: "assets/examples/01-orbital-engine.glb",
    title: "Orbital Engine",
    description: "Gold reactor, spinning gyroscope rings and jewel-toned satellites.",
    clips: ["Orbital Waltz", "Gyroscope Drive"],
  },
  {
    path: "assets/examples/02-neon-bot.glb",
    title: "Neon Bot",
    description: "An articulated enamel-and-chrome robot dancing, walking and waving.",
    clips: ["Dance Loop", "Walk Cycle", "Wave Hello"],
  },
  {
    path: "assets/examples/03-prismatic-bloom.glb",
    title: "Prismatic Bloom",
    description: "Layered iridescent petals opening around a luminous mechanical heart.",
    clips: ["Bloom & Breathe", "Solar Spiral"],
  },
] as const;

type V3 = [number, number, number];
type Quaternion = [number, number, number, number];
type Shape = { positions: number[]; normals: number[]; indices: number[] };
type Node = {
  name: string;
  mesh?: number;
  translation?: V3;
  rotation?: Quaternion;
  scale?: V3;
  children?: number[];
};
type Track = { node: number; path: "translation" | "rotation" | "scale"; at: (phase: number) => number[] };
const TAU = Math.PI * 2;
const aligned = (length: number) => (length + 3) & ~3;

function rotation(axis: V3, angle: number): Quaternion {
  const half = angle / 2;
  return [axis[0] * Math.sin(half), axis[1] * Math.sin(half), axis[2] * Math.sin(half), Math.cos(half)];
}

const X: V3 = [1, 0, 0];
const Y: V3 = [0, 1, 0];
const Z: V3 = [0, 0, 1];
const spin = (node: number, axis: V3, angle: (phase: number) => number): Track => ({
  node, path: "rotation", at: (phase) => rotation(axis, angle(phase)),
});

/** Shared indexed surfaces keep three detailed examples below half a megabyte combined. */
function surface(segments: number, rows: number, vertex: (u: number, v: number) => [V3, V3]): Shape {
  const shape: Shape = { positions: [], normals: [], indices: [] };
  for (let row = 0; row <= rows; row += 1) {
    for (let segment = 0; segment <= segments; segment += 1) {
      const [position, normal] = vertex(segment / segments, row / rows);
      shape.positions.push(...position);
      shape.normals.push(...normal);
    }
  }
  for (let row = 0; row < rows; row += 1) {
    for (let segment = 0; segment < segments; segment += 1) {
      const a = row * (segments + 1) + segment;
      const b = a + 1;
      const d = a + segments + 1;
      shape.indices.push(a, b, d, b, d + 1, d);
    }
  }
  return shape;
}

function sphere(): Shape {
  return surface(28, 18, (u, v) => {
    const latitude = (v - 0.5) * Math.PI;
    const n: V3 = [Math.cos(latitude) * Math.cos(u * TAU), Math.sin(latitude), -Math.cos(latitude) * Math.sin(u * TAU)];
    return [n, n];
  });
}

function ring(radius = 1, tube = 0.045): Shape {
  return surface(64, 10, (u, v) => {
    const n: V3 = [Math.cos(v * TAU) * Math.cos(u * TAU), Math.cos(v * TAU) * Math.sin(u * TAU), Math.sin(v * TAU)];
    return [[radius * Math.cos(u * TAU) + tube * n[0], radius * Math.sin(u * TAU) + tube * n[1], tube * n[2]], n];
  });
}

function box(): Shape {
  const shape: Shape = { positions: [], normals: [], indices: [] };
  const faces: [V3, V3, V3][] = [
    [[1, 0, 0], [0, 0, -1], [0, 1, 0]], [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
    [[0, 1, 0], [1, 0, 0], [0, 0, -1]], [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
  ];
  for (const [normal, u, v] of faces) {
    const start = shape.positions.length / 3;
    for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      shape.positions.push(...normal.map((n, axis) => n + a * u[axis] + b * v[axis]));
      shape.normals.push(...normal);
    }
    shape.indices.push(start, start + 1, start + 2, start, start + 2, start + 3);
  }
  return shape;
}

function cylinder(): Shape {
  const shape = surface(48, 1, (u, v) => {
    const n: V3 = [Math.cos(u * TAU), 0, -Math.sin(u * TAU)];
    return [[n[0], v * 2 - 1, n[2]], n];
  });
  for (const sign of [-1, 1]) {
    const center = shape.positions.length / 3;
    shape.positions.push(0, sign, 0);
    shape.normals.push(0, sign, 0);
    for (let i = 0; i <= 48; i += 1) {
      shape.positions.push(Math.cos(i / 48 * TAU), sign, -Math.sin(i / 48 * TAU));
      shape.normals.push(0, sign, 0);
      if (i > 0) shape.indices.push(...(sign === 1 ? [center, center + i, center + i + 1] : [center, center + i + 1, center + i]));
    }
  }
  return shape;
}

/** Only glTF's standard node animation and PBR materials; no application-specific playback data. */
class Model {
  private readonly chunks: Uint8Array[] = [];
  private byteLength = 0;
  private readonly bufferViews: object[] = [];
  private readonly accessors: object[] = [];
  private readonly materials: object[] = [];
  private readonly meshes: object[] = [];
  private readonly nodes: Node[] = [];
  private readonly roots: number[] = [];
  private readonly animations: object[] = [];
  private readonly geometry = new Map<Shape, { attributes: { POSITION: number; NORMAL: number }; indices: number }>();
  private readonly meshCache = new Map<string, number>();

  material(name: string, color: V3, metal: number, roughness: number, glow: V3 = [0, 0, 0], iridescent = false): number {
    this.materials.push({
      name,
      pbrMetallicRoughness: { baseColorFactor: [...color, 1], metallicFactor: metal, roughnessFactor: roughness },
      emissiveFactor: glow,
      extensions: {
        KHR_materials_clearcoat: { clearcoatFactor: 0.7, clearcoatRoughnessFactor: 0.18 },
        ...(iridescent ? { KHR_materials_iridescence: { iridescenceFactor: 1, iridescenceIor: 1.4, iridescenceThicknessMinimum: 180, iridescenceThicknessMaximum: 480 } } : {}),
      },
    });
    return this.materials.length - 1;
  }

  private accessor(values: number[], type: "SCALAR" | "VEC3" | "VEC4", indices = false): number {
    const data = indices ? new Uint16Array(values) : new Float32Array(values);
    const width = type === "SCALAR" ? 1 : type === "VEC3" ? 3 : 4;
    const minimum = Array.from({ length: width }, () => Infinity);
    const maximum = Array.from({ length: width }, () => -Infinity);
    data.forEach((value, index) => {
      minimum[index % width] = Math.min(minimum[index % width], value);
      maximum[index % width] = Math.max(maximum[index % width], value);
    });
    const bufferView = this.bufferViews.length;
    this.bufferViews.push({ buffer: 0, byteOffset: this.byteLength, byteLength: data.byteLength });
    this.chunks.push(new Uint8Array(data.buffer));
    this.byteLength += aligned(data.byteLength);
    this.accessors.push({ bufferView, componentType: indices ? 5123 : 5126, count: values.length / width, type, min: minimum, max: maximum });
    return this.accessors.length - 1;
  }

  mesh(shape: Shape, material: number): number {
    let geometry = this.geometry.get(shape);
    if (!geometry) {
      geometry = { attributes: { POSITION: this.accessor(shape.positions, "VEC3"), NORMAL: this.accessor(shape.normals, "VEC3") }, indices: this.accessor(shape.indices, "SCALAR", true) };
      this.geometry.set(shape, geometry);
    }
    const key = `${geometry.indices}:${material}`;
    let mesh = this.meshCache.get(key);
    if (mesh === undefined) {
      mesh = this.meshes.length;
      this.meshes.push({ primitives: [{ ...geometry, material }] });
      this.meshCache.set(key, mesh);
    }
    return mesh;
  }

  node(name: string, props: Omit<Node, "name"> = {}, parent?: number): number {
    const index = this.nodes.length;
    this.nodes.push({ name, ...props });
    if (parent === undefined) this.roots.push(index);
    else (this.nodes[parent].children ??= []).push(index);
    return index;
  }

  clip(name: string, duration: number, tracks: Track[]): void {
    const times = Array.from({ length: 33 }, (_, i) => duration * i / 32);
    const input = this.accessor(times, "SCALAR");
    this.animations.push({
      name,
      samplers: tracks.map((track) => ({ input, output: this.accessor(times.flatMap((_, i) => track.at(i / 32)), track.path === "rotation" ? "VEC4" : "VEC3"), interpolation: "LINEAR" })),
      channels: tracks.map((track, sampler) => ({ sampler, target: { node: track.node, path: track.path } })),
    });
  }

  glb(): Uint8Array {
    const json = new TextEncoder().encode(JSON.stringify({
      asset: { version: "2.0", generator: "Cadre original animation examples" },
      extensionsUsed: ["KHR_materials_clearcoat", "KHR_materials_iridescence"],
      scene: 0, scenes: [{ nodes: this.roots }], nodes: this.nodes, meshes: this.meshes,
      materials: this.materials, animations: this.animations,
      buffers: [{ byteLength: this.byteLength }], bufferViews: this.bufferViews, accessors: this.accessors,
    }));
    const jsonLength = aligned(json.byteLength);
    const binStart = 20 + jsonLength;
    const result = new Uint8Array(binStart + 8 + this.byteLength);
    const view = new DataView(result.buffer);
    [[0, 0x46546c67], [4, 2], [8, result.byteLength], [12, jsonLength], [16, 0x4e4f534a], [binStart, this.byteLength], [binStart + 4, 0x004e4942]].forEach(([offset, value]) => view.setUint32(offset, value, true));
    result.set(json, 20);
    result.fill(0x20, 20 + json.byteLength, binStart);
    let offset = binStart + 8;
    for (const chunk of this.chunks) {
      result.set(chunk, offset);
      offset += aligned(chunk.byteLength);
    }
    return result;
  }
}

function orbitalEngine(): Uint8Array {
  const m = new Model();
  const orb = sphere(), hoop = ring(), drum = cylinder();
  const gold = m.material("Brushed champagne gold", [0.95, 0.63, 0.18], 0.92, 0.22);
  const dark = m.material("Midnight titanium", [0.045, 0.065, 0.12], 0.75, 0.3);
  const cyan = m.material("Ion blue", [0.04, 0.6, 0.95], 0.65, 0.18, [0.03, 0.28, 0.5]);
  const pink = m.material("Amethyst", [0.63, 0.16, 0.95], 0.7, 0.2, [0.12, 0.01, 0.23], true);
  m.node("Reactor_plinth", { mesh: m.mesh(drum, dark), translation: [0, 0.12, 0], scale: [1.48, 0.12, 1.48] });
  m.node("Plinth_light", { mesh: m.mesh(hoop, cyan), translation: [0, 0.26, 0], rotation: rotation(X, Math.PI / 2), scale: [1.35, 1.35, 1.35] });
  m.node("Reactor_pedestal", { mesh: m.mesh(drum, gold), translation: [0, 0.42, 0], scale: [0.35, 0.18, 0.35] });
  const center = m.node("Reactor_assembly", { translation: [0, 2.13, 0] });
  const heart = m.node("Golden_heart", { mesh: m.mesh(orb, gold), scale: [0.48, 0.62, 0.48] }, center);
  m.node("Core_equator", { mesh: m.mesh(hoop, cyan), scale: [0.57, 0.57, 0.57], rotation: rotation(X, Math.PI / 2) }, center);
  const axes: V3[] = [Y, X, Z];
  const rotors: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    const rotor = m.node(`Gimbal_${i}`, { rotation: rotation(axes[i], 0.35 + i * 0.65) }, center);
    rotors.push(rotor);
    const radius = 0.89 + i * 0.3;
    m.node(`Orbit_ring_${i}`, { mesh: m.mesh(hoop, i === 1 ? gold : cyan), scale: [radius, radius, radius] }, rotor);
    for (let j = 0; j < 3; j += 1) {
      const angle = j / 3 * TAU;
      m.node(`Satellite_${i}_${j}`, { mesh: m.mesh(orb, j % 2 === 0 ? pink : gold), translation: [radius * Math.cos(angle), radius * Math.sin(angle), 0], scale: [0.115, 0.115, 0.115] }, rotor);
    }
  }
  m.clip("Orbital Waltz", 8, [
    ...rotors.map((node, i) => spin(node, axes[i], (t) => 0.35 + i * 0.65 + TAU * t * (i % 2 ? -1 : 1))),
    { node: heart, path: "scale", at: (t) => { const pulse = 1 + 0.08 * Math.sin(t * TAU * 2); return [0.48 * pulse, 0.62 * pulse, 0.48 * pulse]; } },
  ]);
  m.clip("Gyroscope Drive", 12, [
    spin(center, Y, (t) => TAU * t),
    ...rotors.map((node, i) => spin(node, axes[i], (t) => 0.35 + i * 0.65 + TAU * t * (i + 1))),
    spin(heart, Z, (t) => TAU * t),
  ]);
  return m.glb();
}

function neonBot(): Uint8Array {
  const m = new Model();
  const orb = sphere(), block = box(), hoop = ring(), drum = cylinder();
  const white = m.material("Pearlescent enamel", [0.74, 0.8, 0.96], 0.38, 0.24, [0, 0, 0], true);
  const dark = m.material("Graphite joints", [0.035, 0.05, 0.095], 0.78, 0.3);
  const cyan = m.material("Cyan circuits", [0.05, 0.8, 1], 0.5, 0.2, [0.03, 0.65, 1]);
  const pink = m.material("Magenta accents", [0.95, 0.06, 0.39], 0.65, 0.24, [0.28, 0.01, 0.09]);
  const gold = m.material("Warm chrome", [0.96, 0.58, 0.17], 0.95, 0.19);
  m.node("Stage", { mesh: m.mesh(drum, dark), translation: [0, 0.09, 0], scale: [1.58, 0.09, 1.58] });
  m.node("Stage_rim", { mesh: m.mesh(hoop, pink), translation: [0, 0.19, 0], scale: [1.46, 1.46, 1.46], rotation: rotation(X, Math.PI / 2) });
  const hips = m.node("Hips", { translation: [0, 1.42, 0] });
  const part = (name: string, shape: Shape, material: number, translation: V3, scale: V3, parent: number) => m.node(name, { mesh: m.mesh(shape, material), translation, scale }, parent);
  part("Torso", block, white, [0, 0.4, 0], [0.48, 0.49, 0.27], hips);
  part("Chest_panel", block, dark, [0, 0.45, 0.282], [0.34, 0.31, 0.018], hips);
  const reactor = part("Chest_reactor", hoop, cyan, [0, 0.46, 0.32], [0.22, 0.22, 0.22], hips);
  part("Chest_core", orb, pink, [0, 0.46, 0.315], [0.11, 0.11, 0.05], hips);
  part("Belt", block, gold, [0, -0.04, 0], [0.43, 0.09, 0.29], hips);
  const head = m.node("Head", { translation: [0, 0.96, 0] }, hips);
  part("Helmet", block, white, [0, 0.25, 0], [0.44, 0.3, 0.3], head);
  part("Visor", block, dark, [0, 0.26, 0.31], [0.37, 0.2, 0.018], head);
  for (const side of [-1, 1]) part(`Eye_${side}`, block, cyan, [side * 0.17, 0.29, 0.335], [0.082, 0.043, 0.016], head);
  part("Smile", block, pink, [0, 0.13, 0.335], [0.075, 0.017, 0.016], head);
  part("Antenna", drum, gold, [0, 0.69, 0], [0.035, 0.15, 0.035], head);
  part("Antenna_beacon", orb, pink, [0, 0.88, 0], [0.092, 0.092, 0.092], head);
  const shoulders: number[] = [], elbows: number[] = [], thighs: number[] = [], knees: number[] = [];
  for (const side of [-1, 1]) {
    const shoulder = m.node(`Shoulder_${side}`, { translation: [side * 0.65, 0.71, 0], rotation: rotation(Z, side * 0.13) }, hips);
    shoulders.push(shoulder);
    part(`Shoulder_joint_${side}`, orb, pink, [0, 0, 0], [0.18, 0.18, 0.18], shoulder);
    part(`Upper_arm_${side}`, block, white, [0, -0.28, 0], [0.14, 0.26, 0.16], shoulder);
    const elbow = m.node(`Elbow_${side}`, { translation: [0, -0.56, 0] }, shoulder);
    elbows.push(elbow);
    part(`Elbow_joint_${side}`, orb, dark, [0, 0, 0], [0.145, 0.145, 0.145], elbow);
    part(`Forearm_${side}`, block, white, [0, -0.22, 0], [0.16, 0.2, 0.18], elbow);
    part(`Wrist_light_${side}`, block, cyan, [0, -0.39, 0], [0.165, 0.04, 0.185], elbow);
    part(`Hand_${side}`, orb, dark, [0, -0.53, 0], [0.17, 0.18, 0.17], elbow);
    const thigh = m.node(`Hip_joint_${side}`, { translation: [side * 0.27, -0.16, 0] }, hips);
    thighs.push(thigh);
    part(`Thigh_${side}`, block, white, [0, -0.25, 0], [0.17, 0.23, 0.18], thigh);
    const knee = m.node(`Knee_${side}`, { translation: [0, -0.52, 0] }, thigh);
    knees.push(knee);
    part(`Knee_joint_${side}`, orb, pink, [0, 0, 0], [0.16, 0.16, 0.16], knee);
    part(`Shin_${side}`, block, white, [0, -0.21, 0], [0.145, 0.2, 0.16], knee);
    part(`Shoe_${side}`, block, dark, [0, -0.43, 0.1], [0.22, 0.105, 0.32], knee);
    part(`Shoe_toe_${side}`, block, cyan, [0, -0.43, 0.425], [0.17, 0.035, 0.012], knee);
  }
  const bounce = (amount: number, cycles = 2): Track => ({ node: hips, path: "translation", at: (t) => [0, 1.42 + amount * (1 - Math.cos(t * TAU * cycles)), 0] });
  m.clip("Dance Loop", 4, [
    bounce(0.07), spin(hips, Y, (t) => 0.3 * Math.sin(t * TAU)), spin(head, Z, (t) => 0.13 * Math.sin(t * TAU * 2)),
    ...shoulders.map((node, i) => spin(node, Z, (t) => (i * 2 - 1) * (0.5 + 0.65 * Math.sin(t * TAU + i * Math.PI)))),
    ...elbows.map((node, i) => spin(node, X, (t) => -0.7 + 0.5 * Math.sin(t * TAU * 2 + i * Math.PI))),
    { node: reactor, path: "scale", at: (t) => { const pulse = 0.22 + 0.025 * Math.sin(t * TAU * 4); return [pulse, pulse, pulse]; } },
  ]);
  m.clip("Walk Cycle", 4.8, [
    bounce(0.055, 4),
    ...thighs.map((node, i) => spin(node, X, (t) => 0.45 * Math.sin(t * TAU * 2 + i * Math.PI))),
    ...knees.map((node, i) => spin(node, X, (t) => Math.max(0, -Math.sin(t * TAU * 2 + i * Math.PI)) * 0.65)),
    ...shoulders.map((node, i) => spin(node, X, (t) => -0.45 * Math.sin(t * TAU * 2 + i * Math.PI))),
    spin(head, Y, (t) => 0.1 * Math.sin(t * TAU)),
  ]);
  m.clip("Wave Hello", 6, [
    bounce(0.025), spin(head, Z, (t) => -0.12 * (1 - Math.cos(t * TAU))),
    spin(shoulders[1], Z, (t) => 0.13 + 1.95 * Math.sin(t * Math.PI) ** 2),
    spin(elbows[1], Z, (t) => Math.sin(t * Math.PI) ** 2 * (0.45 + 0.5 * Math.sin(t * TAU * 4))),
    spin(shoulders[0], Z, (t) => -0.13 - 0.12 * Math.sin(t * TAU)),
  ]);
  return m.glb();
}

function prismaticBloom(): Uint8Array {
  const m = new Model();
  const orb = sphere(), hoop = ring(), drum = cylinder();
  const dark = m.material("Obsidian ceramic", [0.035, 0.045, 0.09], 0.55, 0.22);
  const gold = m.material("Rose gold frame", [0.95, 0.52, 0.3], 0.93, 0.2);
  const cyan = m.material("Luminous pollen", [0.2, 0.95, 0.92], 0.4, 0.16, [0.05, 0.55, 0.42]);
  const petalColors: V3[] = [[0.42, 0.13, 0.89], [0.13, 0.57, 0.8], [0.88, 0.19, 0.52], [0.12, 0.7, 0.53]];
  const enamels = petalColors.map((color, i) => m.material(`Prismatic_enamel_${i}`, color, 0.7, 0.22, color.map((v) => v * 0.025) as V3, true));
  m.node("Flower_vessel", { mesh: m.mesh(drum, dark), translation: [0, 0.18, 0], scale: [1.12, 0.18, 1.12] });
  m.node("Vessel_rim", { mesh: m.mesh(hoop, gold), translation: [0, 0.36, 0], rotation: rotation(X, Math.PI / 2), scale: [1.04, 1.04, 1.04] });
  m.node("Stem", { mesh: m.mesh(drum, gold), translation: [0, 1.07, 0], scale: [0.105, 0.73, 0.105] });
  for (let i = 0; i < 4; i += 1) m.node(`Stem_collar_${i}`, { mesh: m.mesh(hoop, cyan), translation: [0, 0.55 + i * 0.3, 0], rotation: rotation(X, Math.PI / 2), scale: [0.15, 0.15, 0.15] });
  const blossom = m.node("Blossom", { translation: [0, 1.8, 0] });
  m.node("Flower_heart", { mesh: m.mesh(orb, cyan), translation: [0, 0.18, 0], scale: [0.36, 0.33, 0.36] }, blossom);
  const petals: { node: number; layer: number; angle: number }[] = [];
  for (let layer = 0; layer < 2; layer += 1) {
    const count = layer === 0 ? 10 : 7;
    const length = layer === 0 ? 1.1 : 0.83;
    for (let i = 0; i < count; i += 1) {
      const angle = (i + layer * 0.5) / count * TAU;
      const radial = m.node(`Petal_radial_${layer}_${i}`, { translation: [0, layer * 0.12, 0], rotation: rotation(Y, angle) }, blossom);
      const node = m.node(`Petal_hinge_${layer}_${i}`, { rotation: rotation(X, 0.65 + layer * 0.17) }, radial);
      petals.push({ node, layer, angle });
      m.node(`Petal_${layer}_${i}`, { mesh: m.mesh(orb, enamels[(i + layer) % enamels.length]), translation: [0, length, 0], scale: [0.36 - layer * 0.075, length, 0.105] }, node);
      m.node(`Petal_spine_${layer}_${i}`, { mesh: m.mesh(orb, gold), translation: [0, length * 0.92, -0.097], scale: [0.018, length * 0.76, 0.012] }, node);
      m.node(`Petal_tip_${layer}_${i}`, { mesh: m.mesh(orb, cyan), translation: [0, length * 1.87, 0], scale: [0.047, 0.047, 0.047] }, node);
    }
  }
  for (let i = 0; i < 9; i += 1) {
    const a = i / 9 * TAU;
    m.node(`Stamen_${i}`, { mesh: m.mesh(orb, gold), translation: [Math.cos(a) * 0.33, 0.42, Math.sin(a) * 0.33], scale: [0.055, 0.13, 0.055] }, blossom);
  }
  m.clip("Bloom & Breathe", 8, petals.map(({ node, layer }) => spin(node, X, (t) => 0.65 + layer * 0.17 + 0.65 * Math.sin(t * Math.PI) ** 2)));
  m.clip("Solar Spiral", 12, [
    spin(blossom, Y, (t) => TAU * t),
    ...petals.map(({ node, layer, angle }) => spin(node, X, (t) => 0.99 + layer * 0.17 + 0.3 * Math.sin(t * TAU * 2 + angle))),
  ]);
  return m.glb();
}

/** Absolute workspace paths, identical bytes on every call; no network, texture or decoder assets. */
export function pbrAnimationExampleFiles(root: string): Record<string, Uint8Array> {
  const builders = [orbitalEngine, neonBot, prismaticBloom];
  return Object.fromEntries(PBR_ANIMATION_EXAMPLES.map((example, index) => [`${root.replace(/\/$/, "")}/${example.path}`, builders[index]() ]));
}
