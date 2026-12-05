export type Vec3 = [number, number, number];
export const add = (a: Vec3, b: Vec3): Vec3 => [
  a[0] + b[0],
  a[1] + b[1],
  a[2] + b[2],
];
export const scale = (a: Vec3, n: number): Vec3 => [
  a[0] * n,
  a[1] * n,
  a[2] * n,
];
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const normal = (a: Vec3): Vec3 => scale(a, 1 / (Math.hypot(...a) || 1));
export const dot = (a: Vec3, b: Vec3) =>
  a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export interface TreeSettings {
  height: number;
  density: number;
  spread: number;
  leafSize: number;
  colorA: Vec3;
  colorB: Vec3;
  colorMix: number;
  mirrors: number;
  recursion: number;
  phase: number;
}

export function treeMesh(tree: TreeSettings, seed = 47, compact = false) {
  const random = () =>
    (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const vertices: number[] = [];
  // Folded, pointed leaves: each triangle catches light independently.
  function leaf(origin: Vec3, direction: Vec3, length: number) {
    const axis = normal(direction);
    const side = normal(cross(axis, [0.2, 1, 0.3]));
    const lift = normal(cross(side, axis));
    const tint = 2 + random();
    const emit = (a: Vec3, b: Vec3, c: Vec3, material = tint) => {
      const n = normal(cross(add(b, scale(a, -1)), add(c, scale(a, -1))));
      for (const point of [a, b, c]) vertices.push(...point, ...n, material);
    };
    // Serrated edges, raised midrib and six separate folded panels per side.
    // The fine silver vein is geometry, so it catches the moving crystal light.
    let left = origin,
      right = origin,
      ridge = origin;
    for (let i = 1; i <= 6; i++) {
      const t = i / 6;
      const center = add(origin, scale(axis, length * t));
      const width = Math.sin(t * Math.PI) * length * (i % 2 ? 0.27 : 0.21);
      const nextLeft = add(center, scale(side, width));
      const nextRight = add(center, scale(side, -width));
      const nextRidge = add(
        center,
        scale(lift, Math.sin(t * Math.PI) * length * 0.12),
      );
      emit(left, nextLeft, ridge);
      emit(nextLeft, nextRidge, ridge);
      emit(right, ridge, nextRight);
      emit(nextRight, ridge, nextRidge);
      emit(
        add(ridge, scale(side, length * 0.012)),
        add(ridge, scale(side, -length * 0.012)),
        nextRidge,
        0.9,
      );
      left = nextLeft;
      right = nextRight;
      ridge = nextRidge;
    }
  }

  // A tapered, crooked tube with longitudinal ridges in its bark.
  function limb(
    start: Vec3,
    direction: Vec3,
    length: number,
    radius: number,
    depth: number,
    root = false,
  ) {
    let p = start;
    let dir = normal(direction);
    const points: Vec3[] = [p];
    const steps = depth > 3 ? 12 : depth > 1 ? 6 : 3;
    for (let i = 0; i < steps; i++) {
      dir = normal(
        add(dir, [
          (random() - 0.5) * 0.28,
          root ? -0.04 : 0.055,
          (random() - 0.5) * 0.28,
        ]),
      );
      p = add(p, scale(dir, length / steps));
      points.push(p);
    }
    const rings: { p: Vec3; n: Vec3; bark: number }[][] = [];
    const sides = depth > 3 ? 16 : depth > 1 ? 8 : 5;
    let previousU: Vec3 | null = null;
    for (let i = 0; i <= steps; i++) {
      const axis = normal(
        add(
          points[Math.min(i + 1, steps)]!,
          scale(points[Math.max(0, i - 1)]!, -1),
        ),
      );
      // Transport the ring basis along the curve; switching reference axes
      // between rings would twist the bark into abrupt triangular seams.
      const u: Vec3 = previousU
        ? normal(add(previousU, scale(axis, -dot(previousU, axis))))
        : normal(cross(axis, Math.abs(axis[1]) > 0.95 ? [1, 0, 0] : [0, 1, 0]));
      previousU = u;
      const v = cross(axis, u);
      const r = radius * (1 - (0.6 * i) / steps);
      const ring = [];
      for (let j = 0; j < sides; j++) {
        const angle = (j / sides) * Math.PI * 2;
        const n = add(scale(u, Math.cos(angle)), scale(v, Math.sin(angle)));
        const ridge =
          1 +
          0.18 * Math.sin(j * 7.1 + i * 0.5) +
          0.045 * Math.cos(i * 4.3 + j);
        ring.push({
          p: add(points[i]!, scale(n, r * ridge)),
          n,
          bark: 0.5 + 0.5 * Math.sin(j * 8.7 + i * 0.7),
        });
      }
      rings.push(ring);
    }

    for (let i = 0; i < steps; i++)
      for (let j = 0; j < sides; j++) {
        const k = (j + 1) % sides;
        const corners = [
          rings[i]![j]!,
          rings[i + 1]![j]!,
          rings[i]![k]!,
          rings[i]![k]!,
          rings[i + 1]![j]!,
          rings[i + 1]![k]!,
        ];
        for (let triangle = 0; triangle < 6; triangle += 3) {
          const a = corners[triangle]!,
            b = corners[triangle + 1]!,
            c = corners[triangle + 2]!;
          let face = normal(
            cross(add(b.p, scale(a.p, -1)), add(c.p, scale(a.p, -1))),
          );
          if (dot(face, a.n) < 0) face = scale(face, -1);
          for (const point of [a, b, c])
            vertices.push(...point.p, ...face, point.bark);
        }
      }
    if (!root && depth <= 2) {
      for (let i = 1; i <= steps; i++) {
        for (const side of [-1, 1]) {
          const angle = random() * Math.PI * 2;
          leaf(
            points[i]!,
            [Math.cos(angle) * side, 0.25 + random() * 0.7, Math.sin(angle)],
            tree.leafSize * (0.65 + random() * 0.85),
          );
        }
      }
    }
    if (depth <= 0) return;
    const count = root
      ? depth > 2
        ? 3
        : 2
      : 2 + Number(depth > 1 && random() < tree.density);
    for (let i = 0; i < count; i++) {
      const angle = random() * Math.PI * 2;
      const spread = root ? 0.75 : tree.spread;
      const next = normal(
        add(scale(dir, 0.7), [
          Math.cos(angle) * spread,
          root ? -0.12 : 0.25,
          Math.sin(angle) * spread,
        ]),
      );
      const origin =
        points[i === 0 ? steps : 1 + Math.floor(random() * (steps - 1))]!;
      limb(
        origin,
        next,
        length * (0.53 + random() * 0.18),
        radius * 0.42,
        depth - 1,
        root,
      );
    }
  }
  limb([0, -1.8, 0], [0, 1, 0], 3.6 * tree.height, 0.34, compact ? 5 : 6);
  const boughs = 5 + Math.floor(tree.density * 4);
  for (let i = 0; i < boughs; i++) {
    const a = (i / boughs) * Math.PI * 2;
    limb(
      [0, (-0.6 + i * 0.3) * tree.height, 0],
      [Math.cos(a), 0.75, Math.sin(a)],
      (1.5 + random() * 0.8) * tree.height,
      0.12,
      compact ? 3 : 4,
    );
  }
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    limb(
      [0, -1.7, 0],
      [Math.cos(a), -0.6, Math.sin(a)],
      2.2 + random(),
      0.24,
      4,
      true,
    );
  }
  return new Float32Array(vertices);
}
