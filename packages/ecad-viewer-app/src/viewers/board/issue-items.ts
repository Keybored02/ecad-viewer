/**
 * What a DRC violation's items look like: their own copper, silkscreen or
 * text, taken from the board's painters so that it is exactly what is drawn.
 */
import { Angle, BBox, Matrix3, Vec2 } from "../../base/math";
import { Circle, Polygon, Polyline } from "../../graphics";
import { NullRenderer } from "../../graphics/null-renderer";
import * as board_items from "../../kicad/board";
import type { BoardTheme } from "../../kicad";
import {
    box_area,
    type IssueItem,
    type IssueRef,
    type IssueShape,
} from "../base/issue-marker";
import type { LayerSet } from "./layers";
import { BoardPainter } from "./painter";

type Found = { item: object; footprint?: board_items.Footprint };

/** Ends of courtyard lines this near are joined, in mm. */
const JOINED = 0.02;

const id_of = (item: object): string | undefined => {
    const { uuid, tstamp } = item as { uuid?: string; tstamp?: string };
    return uuid || tstamp || undefined;
};

/** Every item of the board that a report can name, by uuid. */
export function index_board(board: board_items.KicadPCB): Map<string, Found> {
    const found = new Map<string, Found>();
    const add = (item: object, footprint?: board_items.Footprint) => {
        const id = id_of(item);
        if (id && !found.has(id)) found.set(id, { item, footprint });
    };
    for (const item of board.items()) {
        add(item);
        if (item instanceof board_items.Footprint)
            for (const part of item.items()) add(part, item);
    }
    return found;
}

const footprint_matrix = ({ at }: board_items.Footprint) =>
    Matrix3.translation(at.position.x, at.position.y).rotate_self(
        Angle.deg_to_rad(at.rotation),
    );

function ring(center: Vec2, radius: number): Vec2[] {
    const points: Vec2[] = [];
    for (let i = 0; i <= 48; i++) {
        const angle = (Math.PI * i) / 24;
        points.push(
            new Vec2(
                center.x + radius * Math.cos(angle),
                center.y + radius * Math.sin(angle),
            ),
        );
    }
    return points;
}

/** The lines that make up a courtyard, joined into closed areas. */
export function closed_areas(shapes: readonly IssueShape[]): IssueShape[] {
    const areas: IssueShape[] = [];
    const lines: Vec2[][] = [];
    const same = (a: Vec2, b: Vec2) =>
        Math.hypot(a.x - b.x, a.y - b.y) <= JOINED;
    for (const shape of shapes) {
        if (shape.kind !== "stroke") areas.push(shape);
        else if (shape.points.length > 1) lines.push([...shape.points]);
    }
    while (lines.length) {
        const path = lines.pop()!;
        while (!same(path[0]!, path.at(-1)!)) {
            const end = path.at(-1)!;
            const next = lines.findIndex(
                (line) => same(line[0]!, end) || same(line.at(-1)!, end),
            );
            if (next < 0) break;
            const [line] = lines.splice(next, 1);
            if (!same(line![0]!, end)) line!.reverse();
            path.push(...line!.slice(1));
        }
        if (path.length > 2) areas.push({ kind: "area", points: path });
    }
    return areas;
}

const on_layer = (layers: readonly string[], name: string) =>
    layers.includes(name) || (name.endsWith(".Cu") && layers.includes("*.Cu"));

/** The layers an item is on; none when it is not tied to any. */
function layers_of(item: object): readonly string[] {
    if (item instanceof board_items.Via) return ["*.Cu"];
    if (item instanceof board_items.Zone) return item.layer_names;
    if (item instanceof board_items.Pad) return item.layers;
    const { layer } = item as { layer?: string | { name: string } };
    if (!layer) return [];
    return [typeof layer === "string" ? layer : layer.name];
}

/** The end of a lone track that nothing meets, or null when both do. */
function loose_end(
    board: board_items.KicadPCB,
    track: board_items.LineSegment | board_items.ArcSegment,
): Vec2 | null {
    const near = (a: Vec2, b: Vec2, reach: number) =>
        Math.hypot(a.x - b.x, a.y - b.y) <= reach;
    const met = (end: Vec2) =>
        board.vias.some((via) => near(via.at.position, end, via.size / 2)) ||
        board.segments.some(
            (other) =>
                other !== track &&
                other.layer === track.layer &&
                (near(other.start, end, other.width / 2) ||
                    near(other.end, end, other.width / 2)),
        ) ||
        board.footprints.some(
            (footprint) =>
                near(footprint.at.position, end, 60) &&
                footprint.pads.some(
                    (pad) =>
                        on_layer(pad.layers, track.layer) &&
                        pad.bbox.contains_point(end),
                ),
        );
    const start = met(track.start);
    const end = met(track.end);
    if (start === end) return null;
    return start ? track.end : track.start;
}

export function board_issue_items(
    board: board_items.KicadPCB,
    index: ReadonlyMap<string, Found>,
    refs: readonly IssueRef[],
    layers: LayerSet,
    theme: BoardTheme,
): IssueItem[] {
    const gfx = new NullRenderer();
    const painter = new BoardPainter(gfx, layers, theme);

    const drawn = ({ item, footprint }: Found): IssueShape[] => {
        const is_ring = !(item instanceof board_items.Via);
        gfx.start_layer("issue");
        gfx.state.push();
        if (footprint) gfx.state.multiply(footprint_matrix(footprint));
        painter.paint_item(layers.selection_fg, item);
        gfx.state.pop();
        const shapes: IssueShape[] = [];
        for (const shape of gfx.end_layer().shapes) {
            if (shape instanceof Polyline)
                shapes.push({
                    kind: "stroke",
                    points: shape.points,
                    width: shape.width,
                });
            else if (shape instanceof Polygon)
                shapes.push({ kind: "area", points: shape.points });
            else if (shape instanceof Circle)
                shapes.push(
                    is_ring && shape.inner_radius > 0
                        ? {
                              kind: "stroke",
                              points: ring(
                                  shape.center,
                                  (shape.radius + shape.inner_radius) / 2,
                              ),
                              width: shape.radius - shape.inner_radius,
                          }
                        : {
                              kind: "disc",
                              center: shape.center,
                              radius: shape.radius,
                          },
                );
        }
        return shapes;
    };

    const outline_of = (footprint: board_items.Footprint): IssueShape[] => {
        const side = footprint.layer.startsWith("B.") ? "B." : "F.";
        const courtyard = footprint.drawings
            .filter((item) => layers_of(item)[0] === `${side}CrtYd`)
            .flatMap((item) => drawn({ item, footprint }));
        const areas = closed_areas(courtyard);
        if (areas.length) return areas;
        const box = footprint.bbox;
        return [box_area(new BBox(box.x, box.y, box.w, box.h))];
    };

    const found = refs.map((ref) => ({ ref, found: index.get(ref.uuid) }));
    return found.flatMap(({ ref, found: entry }): IssueItem[] => {
        const reported =
            ref.x !== undefined && ref.y !== undefined
                ? new Vec2(ref.x, ref.y)
                : undefined;
        if (!entry)
            return reported
                ? [
                      {
                          uuid: ref.uuid,
                          shapes: [],
                          outlined: false,
                          at: reported,
                      },
                  ]
                : [];
        const { item } = entry;
        if (item instanceof board_items.Footprint)
            return [
                { uuid: ref.uuid, shapes: outline_of(item), outlined: true },
            ];
        if (item instanceof board_items.Zone) {
            const others = found.flatMap(({ found: other }) =>
                other && other !== entry ? layers_of(other.item) : [],
            );
            const fills = (item.filled_polygons ?? []).filter(
                (fill) =>
                    !others.length ||
                    on_layer(others, fill.layer) ||
                    others.some((name) => name === "*.Cu"),
            );
            const area = (poly: board_items.Poly): IssueShape => ({
                kind: "area",
                points: poly.points,
            });
            return [
                {
                    uuid: ref.uuid,
                    shapes: item.polygons.map(area),
                    outlined: true,
                    extent: fills.length ? fills.map(area) : undefined,
                },
            ];
        }
        const shapes = drawn(entry);
        const alone = refs.length === 1;
        const track =
            item instanceof board_items.LineSegment ||
            item instanceof board_items.ArcSegment;
        const at =
            (alone && track ? loose_end(board, item) : null) ??
            (shapes.length ? undefined : reported);
        if (!shapes.length && !at) return [];
        return [{ uuid: ref.uuid, shapes, outlined: false, at }];
    });
}
