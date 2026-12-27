/**
 * An ERC or DRC violation on the sheet or board: each item the report names is
 * redrawn alone in its own colour over a dimmed document, and an arrow points
 * at the place where they meet.
 *
 * The report names items by uuid, so a violation between a pad and a track
 * shows that pad and that track, not the parts or nets they belong to.
 */
import { BBox, Vec2 } from "../../base/math";
import type { EcadOverlayPrimitive, EcadOverlayScene } from "./overlay-scene";

export type IssueSeverity = "error" | "warning";

/** A piece of an item as drawn, in document millimetres. */
export type IssueShape =
    | { kind: "stroke"; points: Vec2[]; width: number }
    | { kind: "area"; points: Vec2[] }
    | { kind: "disc"; center: Vec2; radius: number };

/** An item as the report names it, with the place it gives, if any. */
export interface IssueRef {
    uuid: string;
    x?: number;
    y?: number;
}

/** A violation to show. */
export interface Issue {
    severity: IssueSeverity;
    items: readonly IssueRef[];
}

export interface IssueItem {
    uuid: string;
    /** What to draw. Large items, a footprint or a zone, are outlined. */
    shapes: IssueShape[];
    outlined: boolean;
    /** Where the item is, when that is not `shapes`: a zone's fills. */
    extent?: IssueShape[];
    /** The point to mark when the item is alone, else its centre. */
    at?: Vec2;
}

/** The place of a violation: one point, or the gap between two items. */
export interface IssueSpot {
    at: Vec2;
    gap?: [Vec2, Vec2];
}

export const ISSUE_CHANNEL = "issue";
/** On a layer of its own, over the items: a layer does not keep their order. */
export const ISSUE_ARROW_CHANNEL = "issue-arrow";
/** Document layers are drawn at this opacity under a violation. */
export const ISSUE_DIM = 0.3;
/** Lit items let what is on them, such as a pad's net, show through. */
const ISSUE_FILL = 0.55;
/** Colours of the first item and of the others, by document. */
export const ISSUE_COLORS = {
    PCB: ["#ffe14d", "#ff4df0"],
    SCH: ["#c026d3", "#0369a1"],
} as const;
const SEVERITY_COLORS: Record<IssueSeverity, string> = {
    error: "#ef4444",
    warning: "#f59e0b",
};
/** Most points of one item compared with the other. */
const MAX_SAMPLES = 1500;
/** Items this near touch, in mm. */
const TOUCHING = 0.001;

export const issue_color = (context: "SCH" | "PCB", index: number): string =>
    ISSUE_COLORS[context][Math.min(index, 1)]!;

export function shape_bounds(shape: IssueShape): BBox {
    if (shape.kind === "disc") {
        const { center, radius } = shape;
        return new BBox(
            center.x - radius,
            center.y - radius,
            radius * 2,
            radius * 2,
        );
    }
    const box = BBox.from_points(shape.points);
    return shape.kind === "stroke" ? box.grow(shape.width / 2) : box;
}

export const box_area = (box: BBox): IssueShape => ({
    kind: "area",
    points: [box.top_left, box.top_right, box.bottom_right, box.bottom_left],
});

const distance = (a: Vec2, b: Vec2) => Math.hypot(a.x - b.x, a.y - b.y);

/** A shape's sides near a window, enough to measure to it from there. */
interface Sides {
    /** Interleaved x0 y0 x1 y1. */
    ends: number[];
    /** Half of the stroke's width; 0 for an area. */
    reach: number;
    filled: boolean;
}

function sides_of(shape: IssueShape, window: BBox): Sides {
    if (shape.kind === "disc") {
        const { x, y } = shape.center;
        return { ends: [x, y, x, y], reach: shape.radius, filled: false };
    }
    const { points } = shape;
    const filled = shape.kind === "area";
    const reach = filled ? 0 : shape.width / 2;
    const ends: number[] = [];
    if (points.length === 1)
        ends.push(points[0]!.x, points[0]!.y, points[0]!.x, points[0]!.y);
    const last = filled ? points.length : points.length - 1;
    for (let i = 0; i < last; i++) {
        const a = points[i]!;
        const b = points[(i + 1) % points.length]!;
        // Every side level with the window: `inside` counts them.
        if (
            Math.max(a.y, b.y) + reach >= window.y &&
            Math.min(a.y, b.y) - reach <= window.y2
        )
            ends.push(a.x, a.y, b.x, b.y);
    }
    return { ends, reach, filled };
}

function inside({ ends }: Sides, p: Vec2): boolean {
    let odd = false;
    for (let i = 0; i < ends.length; i += 4) {
        const ay = ends[i + 1]!;
        const by = ends[i + 3]!;
        if (ay > p.y === by > p.y) continue;
        const ax = ends[i]!;
        const bx = ends[i + 2]!;
        if (p.x < ((bx - ax) * (p.y - ay)) / (by - ay) + ax) odd = !odd;
    }
    return odd;
}

/** The point of a shape nearest to `p`; `p` itself when it is on the shape. */
function nearest(sides: Sides, p: Vec2): Vec2 | null {
    const { ends, reach, filled } = sides;
    if (filled && inside(sides, p)) return p;
    let best: Vec2 | null = null;
    let best_distance = Infinity;
    for (let i = 0; i < ends.length; i += 4) {
        const ax = ends[i]!;
        const ay = ends[i + 1]!;
        const dx = ends[i + 2]! - ax;
        const dy = ends[i + 3]! - ay;
        const length = dx * dx + dy * dy;
        const along = length ? ((p.x - ax) * dx + (p.y - ay) * dy) / length : 0;
        const t = Math.max(0, Math.min(1, along));
        const x = ax + t * dx;
        const y = ay + t * dy;
        const d = Math.hypot(p.x - x, p.y - y);
        if (d < best_distance) {
            best = new Vec2(x, y);
            best_distance = d;
        }
    }
    if (!best || !reach) return best;
    if (best_distance <= reach) return p;
    const k = reach / best_distance;
    return new Vec2(best.x + (p.x - best.x) * k, best.y + (p.y - best.y) * k);
}

/** Points on the edge of a shape inside `window`, at most `step` apart. */
function* edge_points(
    { ends, reach }: Sides,
    step: number,
    window: BBox,
): Generator<Vec2> {
    for (let i = 0; i < ends.length; i += 4) {
        const a = new Vec2(ends[i]!, ends[i + 1]!);
        const b = new Vec2(ends[i + 2]!, ends[i + 3]!);
        const length = distance(a, b);
        if (reach) {
            for (const end of [a, b])
                for (let k = 0; k < 24; k++) {
                    const angle = (Math.PI * k) / 12;
                    yield new Vec2(
                        end.x + reach * Math.cos(angle),
                        end.y + reach * Math.sin(angle),
                    );
                }
        }
        if (!length) continue;
        // The part of a long side that is in the window.
        let from = 0;
        let to = 1;
        for (const [start, delta, low, high] of [
            [a.x, b.x - a.x, window.x - reach, window.x2 + reach],
            [a.y, b.y - a.y, window.y - reach, window.y2 + reach],
        ] as const) {
            if (!delta) {
                if (start < low || start > high) to = -1;
                continue;
            }
            const t0 = (low - start) / delta;
            const t1 = (high - start) / delta;
            from = Math.max(from, Math.min(t0, t1));
            to = Math.min(to, Math.max(t0, t1));
        }
        if (from > to) continue;
        const count = Math.max(1, Math.ceil(((to - from) * length) / step));
        const nx = (-(b.y - a.y) / length) * reach;
        const ny = ((b.x - a.x) / length) * reach;
        for (let k = 0; k <= count; k++) {
            const t = from + ((to - from) * k) / count;
            const x = a.x + (b.x - a.x) * t;
            const y = a.y + (b.y - a.y) * t;
            yield new Vec2(x, y);
            if (reach) {
                yield new Vec2(x + nx, y + ny);
                yield new Vec2(x - nx, y - ny);
            }
        }
    }
}

const middle = (points: readonly Vec2[]) =>
    new Vec2(
        points.reduce((sum, p) => sum + p.x, 0) / points.length,
        points.reduce((sum, p) => sum + p.y, 0) / points.length,
    );

function bounds_of(shapes: readonly IssueShape[]): BBox {
    return BBox.combine(shapes.map(shape_bounds));
}

export const item_bounds = (item: IssueItem): BBox => bounds_of(item.shapes);

interface Contact {
    overlap: Vec2[];
    gap: [Vec2, Vec2] | null;
    distance: number;
}

/** Compare the parts of two items within `reach` of each other. */
function contact(
    a: readonly IssueShape[],
    b: readonly IssueShape[],
    reach: number,
): Contact {
    const box_a = bounds_of(a).grow(reach);
    const box_b = bounds_of(b).grow(reach);
    const sides_a = a.map((shape) => sides_of(shape, box_b));
    const sides_b = b.map((shape) => sides_of(shape, box_a));
    const found: Contact = { overlap: [], gap: null, distance: Infinity };
    for (const [from, to, window, flipped] of [
        [sides_a, sides_b, box_b, false],
        [sides_b, sides_a, box_a, true],
    ] as const) {
        const step = Math.max(0.005, (window.w + window.h) / 400);
        let taken = 0;
        for (const shape of from) {
            for (const p of edge_points(shape, step, window)) {
                if (++taken > MAX_SAMPLES) break;
                for (const other of to) {
                    const q = nearest(other, p);
                    if (!q) continue;
                    const d = distance(p, q);
                    if (d <= TOUCHING) {
                        found.overlap.push(p);
                        break;
                    }
                    if (d >= found.distance) continue;
                    // Slide along both edges to the narrowest place.
                    let near = p;
                    let far = q;
                    for (let i = 0; i < 12; i++) {
                        near = nearest(shape, far) ?? near;
                        far = nearest(other, near) ?? far;
                    }
                    found.gap = flipped ? [far, near] : [near, far];
                    found.distance = distance(near, far);
                }
            }
        }
    }
    return found;
}

/** Where two items overlap, else the narrowest gap between them. */
export function contact_spot(
    a: readonly IssueShape[],
    b: readonly IssueShape[],
): IssueSpot | null {
    if (!a.length || !b.length) return null;
    const box_a = bounds_of(a);
    const box_b = bounds_of(b);
    // The items may be further apart than their boxes: widen until it is sure.
    let reach =
        Math.hypot(
            Math.max(0, box_a.x - box_b.x2, box_b.x - box_a.x2),
            Math.max(0, box_a.y - box_b.y2, box_b.y - box_a.y2),
        ) + 0.5;
    for (let i = 0; i < 6; i++, reach *= 4) {
        const { overlap, gap, distance: width } = contact(a, b, reach);
        if (overlap.length || width <= TOUCHING) {
            const points = overlap.length ? overlap : gap!;
            return { at: closest_to(middle(points), points, [a, b]) };
        }
        if (gap && width <= reach) return { at: middle(gap), gap };
    }
    return null;
}

/** `p` when it is on every item, else the one of `points` nearest to it. */
function closest_to(
    p: Vec2,
    points: readonly Vec2[],
    items: readonly (readonly IssueShape[])[],
): Vec2 {
    const here = new BBox(p.x, p.y, 0, 0);
    const on = (shapes: readonly IssueShape[]) =>
        shapes.some((shape) => {
            const q = nearest(sides_of(shape, here), p);
            return !!q && distance(p, q) <= TOUCHING;
        });
    if (items.every(on)) return p;
    return points.reduce((best, q) =>
        distance(p, q) < distance(p, best) ? q : best,
    );
}

export function issue_spot(items: readonly IssueItem[]): IssueSpot | null {
    const [first, second] = items;
    if (!first) return null;
    if (second?.shapes.length) {
        const spot = contact_spot(
            first.extent ?? first.shapes,
            second.extent ?? second.shapes,
        );
        if (spot) return spot;
    }
    if (first.at) return { at: first.at };
    return first.shapes.length ? { at: item_bounds(first).center } : null;
}

const origin = { kind: "world" as const, x: 0, y: 0 };
const pairs = (points: readonly Vec2[]) =>
    points.map((p): [number, number] => [p.x, p.y]);

function shape_primitive(
    id: string,
    shape: IssueShape,
    color: string,
    outlined: boolean,
): EcadOverlayPrimitive {
    if (shape.kind === "disc")
        return {
            id,
            kind: "marker",
            anchor: { kind: "world", x: shape.center.x, y: shape.center.y },
            radius: shape.radius,
            fill: color,
            opacity: ISSUE_FILL,
        };
    if (outlined)
        return {
            id,
            kind: "polyline",
            anchor: origin,
            points: pairs(
                shape.kind === "area"
                    ? [...shape.points, shape.points[0]!]
                    : shape.points,
            ),
            stroke: color,
            strokeWidth: 2.5,
            sizing: "screen",
        };
    if (shape.kind === "area")
        return {
            id,
            kind: "polygon",
            anchor: origin,
            points: pairs(shape.points),
            fill: color,
            stroke: color,
            strokeWidth: 0.01,
            opacity: ISSUE_FILL,
        };
    return {
        id,
        kind: "polyline",
        anchor: origin,
        points: pairs(shape.points),
        stroke: color,
        strokeWidth: shape.width,
        opacity: ISSUE_FILL,
    };
}

const foreground = (
    channelId: string,
    context: "SCH" | "PCB",
    primitives: EcadOverlayPrimitive[],
): EcadOverlayScene => ({
    channelId,
    context,
    placement: "foreground",
    visible: true,
    primitives,
});

/** The items of a violation, each in its own colour. */
export const issue_scene = (
    context: "SCH" | "PCB",
    items: readonly IssueItem[],
): EcadOverlayScene =>
    foreground(
        ISSUE_CHANNEL,
        context,
        items.flatMap((item, index) =>
            item.shapes.map((shape, part) =>
                shape_primitive(
                    `${index}:${part}`,
                    shape,
                    issue_color(context, index),
                    item.outlined,
                ),
            ),
        ),
    );

/** The arrow at the place, and a dashed line across the gap if there is one. */
export function issue_arrow_scene(
    context: "SCH" | "PCB",
    severity: IssueSeverity,
    spot: IssueSpot,
): EcadOverlayScene {
    const color = SEVERITY_COLORS[severity];
    const primitives: EcadOverlayPrimitive[] = [];
    if (spot.gap)
        primitives.push({
            id: "gap",
            kind: "polyline",
            anchor: origin,
            points: pairs(spot.gap),
            stroke: color,
            strokeWidth: 2,
            dash: [5, 3],
            sizing: "screen",
        });
    primitives.push({
        id: "arrow",
        kind: "marker",
        glyph: "arrow",
        anchor: { kind: "world", x: spot.at.x, y: spot.at.y },
        radius: 44,
        fill: color,
        stroke: "#ffffff",
        sizing: "screen",
    });
    return foreground(ISSUE_ARROW_CHANNEL, context, primitives);
}

/** What to frame: the spot, with the items that are not far larger than it. */
export function issue_frame(
    items: readonly IssueItem[],
    spot: IssueSpot,
    margin: number,
): BBox {
    const points = spot.gap ?? [spot.at];
    const near = BBox.from_points([...points]).grow(margin);
    const drawn = items.filter((item) => item.shapes.length);
    const whole = BBox.combine([near, ...drawn.map(item_bounds)]);
    return whole.w <= near.w * 2.5 && whole.h <= near.h * 2.5
        ? whole.grow(margin * 0.25)
        : near;
}
