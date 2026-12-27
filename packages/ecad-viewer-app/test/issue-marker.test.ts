/**
 * The marker of an ERC or DRC violation: only the items the report names are
 * lit, as they are drawn, and the arrow is at the place where they meet.
 */
import { expect } from "@esm-bundle/chai";
import { BoardParser, SchematicParser } from "kicad-parser";

import "../build/ecad-viewer.js";

import { BBox, Vec2 } from "../src/base/math";
import { KicadPCB, KicadSch } from "../src/kicad";
import themes from "../src/kicanvas/themes";
import {
    ISSUE_ARROW_CHANNEL,
    contact_spot,
    issue_frame,
    issue_arrow_scene,
    issue_spot,
    type IssueShape,
} from "../src/viewers/base/issue-marker";
import {
    board_issue_items,
    closed_areas,
    index_board,
} from "../src/viewers/board/issue-items";
import type { LayerSet } from "../src/viewers/board/layers";
import { BoardViewer } from "../src/viewers/board/viewer";
import { schematic_issue_items } from "../src/viewers/schematic/issue-items";

const area = (x: number, y: number, w: number, h: number): IssueShape => ({
    kind: "area",
    points: [
        new Vec2(x, y),
        new Vec2(x + w, y),
        new Vec2(x + w, y + h),
        new Vec2(x, y + h),
    ],
});
const stroke = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    width: number,
): IssueShape => ({
    kind: "stroke",
    points: [new Vec2(x0, y0), new Vec2(x1, y1)],
    width,
});

suite("violation marker: the place", () => {
    test("is in the middle of the narrowest gap", () => {
        const spot = contact_spot(
            [area(0, 0, 2, 2)],
            [stroke(2.5, -50, 2.5, 50, 0.4)],
        )!;
        expect(spot.gap![0].x).to.be.closeTo(2, 0.001);
        expect(spot.gap![1].x).to.be.closeTo(2.3, 0.001);
        expect(spot.at.x).to.be.closeTo(2.15, 0.001);
        expect(spot.at.y).to.be.within(0, 2);
    });

    test("is where a track crosses a pad, not the middle of the track", () => {
        const spot = contact_spot(
            [area(0, 0, 1, 1)],
            [stroke(-1, 0.5, 100, 0.5, 0.2)],
        )!;
        expect(spot.gap).to.equal(undefined);
        expect(spot.at.x).to.be.within(0, 1);
        expect(spot.at.y).to.be.closeTo(0.5, 0.1);
    });

    test("is inside a zone that surrounds the other item", () => {
        const spot = contact_spot(
            [{ kind: "disc", center: new Vec2(50, 50), radius: 0.3 }],
            [area(0, 0, 100, 100)],
        )!;
        expect(spot.gap).to.equal(undefined);
        expect(spot.at.x).to.be.closeTo(50, 0.01);
        expect(spot.at.y).to.be.closeTo(50, 0.01);
    });

    test("is found between items whose boxes overlap but do not touch", () => {
        // A diagonal passing the corner of a small pad inside its box.
        const spot = contact_spot(
            [stroke(0, 0, 100, 100, 0.2)],
            [area(80, 10, 1, 1)],
        )!;
        expect(spot.gap).to.not.equal(undefined);
        expect(spot.gap![1].x).to.be.closeTo(80, 0.01);
        expect(spot.gap![1].y).to.be.closeTo(11, 0.01);
    });

    test("frames the place rather than a long track", () => {
        const items = [
            { uuid: "a", shapes: [area(0, 0, 1, 1)], outlined: false },
            {
                uuid: "b",
                shapes: [stroke(1.1, 0.5, 90, 0.5, 0.2)],
                outlined: false,
            },
        ];
        const frame = issue_frame(items, issue_spot(items)!, 3);
        expect(frame.w).to.be.below(16);
        expect(frame.contains_point(new Vec2(1, 0.5))).to.equal(true);
    });

    test("joins the lines of a courtyard whatever their order", () => {
        const [outline, ...rest] = closed_areas([
            stroke(0, 0, 4, 0, 0.05),
            stroke(4, 2, 0, 2, 0.05),
            stroke(4, 2, 4, 0, 0.05),
            stroke(0, 0, 0, 2, 0.05),
        ]);
        expect(rest).to.have.length(0);
        expect(
            BBox.from_points((outline as { points: Vec2[] }).points).w,
        ).to.equal(4);
    });
});

const BOARD = `
(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (paper "A4")
  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user) (44 "Edge.Cuts" user))
  (net 0 "") (net 1 "A") (net 2 "B")
  (gr_rect (start 0 0) (end 40 30) (layer "Edge.Cuts") (width 0.1) (uuid "edge"))
  (footprint "R" (layer "F.Cu") (at 20 10 90) (uuid "fp")
    (property "Reference" "R1" (at 0 -2 90) (layer "F.SilkS") (uuid "ref") (effects (font (size 1 1) (thickness 0.15))))
    (fp_line (start -2 -1) (end 2 -1) (layer "F.SilkS") (width 0.12) (uuid "silk"))
    (pad "1" smd rect (at -1 0 90) (size 1.2 0.8) (layers "F.Cu") (net 1 "A") (uuid "pad1"))
    (pad "2" smd rect (at 1 0 90) (size 1.2 0.8) (layers "F.Cu") (net 2 "B") (uuid "pad2"))
  )
  (segment (start 5 11) (end 30 11) (width 0.2) (layer "F.Cu") (net 2) (uuid "track"))
  (segment (start 30 11) (end 35 11) (width 0.2) (layer "F.Cu") (net 2) (uuid "tail"))
  (via (at 10 20) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1) (uuid "via"))
)
`;

suite("violation marker: board", () => {
    let viewer: BoardViewer;
    setup(async () => {
        const canvas = document.createElement("canvas");
        canvas.width = 800;
        canvas.height = 600;
        document.body.append(canvas);
        viewer = new BoardViewer(canvas, false, themes.default.board);
        await viewer.setup();
        await viewer.load(
            new KicadPCB(
                "i.kicad_pcb",
                new BoardParser().parse(BOARD) as never,
            ),
        );
    });
    teardown(() => {
        const canvas = viewer.canvas;
        viewer.dispose();
        canvas.remove();
    });

    const items = (...uuids: string[]) =>
        board_issue_items(
            viewer.board,
            index_board(viewer.board),
            uuids.map((uuid) => ({ uuid })),
            viewer.layers as LayerSet,
            themes.default.board,
        );

    test("a short is at the pad, and lights that pad alone", () => {
        const [pad, track] = items("pad1", "track");
        const spot = issue_spot([pad!, track!])!;
        // The part is turned: pad 1 is below its centre.
        expect(spot.at.x).to.be.closeTo(20, 0.5);
        expect(spot.at.y).to.be.closeTo(11, 0.15);
        const lit = BBox.combine(
            pad!.shapes.map((shape) =>
                BBox.from_points((shape as { points: Vec2[] }).points),
            ),
        );
        expect(lit.w * lit.h).to.be.closeTo(1.2 * 0.8, 0.01);
    });

    test("one line of a part's silkscreen is where it is drawn", () => {
        const [line] = items("silk");
        const { points } = line!.shapes[0] as { points: Vec2[] };
        for (const p of points) expect(p.x).to.be.closeTo(19, 0.001);
        expect(points.map((p) => p.y).sort((a, b) => a - b)[0]).to.be.closeTo(
            8,
            0.001,
        );
    });

    test("a lone track is marked at its loose end", () => {
        expect(issue_spot(items("tail"))!.at.x).to.equal(35);
    });

    test("an item the board does not have is marked where it was", () => {
        const [item] = board_issue_items(
            viewer.board,
            index_board(viewer.board),
            [{ uuid: "gone", x: 3, y: 4 }],
            viewer.layers as LayerSet,
            themes.default.board,
        );
        expect(item!.shapes).to.have.length(0);
        expect(issue_spot([item!])!.at.x).to.equal(3);
    });

    test("the arrow is drawn over the board until it is cleared", () => {
        const issue = {
            severity: "error" as const,
            items: [{ uuid: "pad1" }, { uuid: "track" }],
        };
        const layers = () =>
            [...viewer.layers.in_display_order()].map((layer) => layer.name);
        const count = layers().length;
        expect(viewer.show_issue(issue)).to.equal(true);
        expect(layers().length).to.equal(count + 2);
        viewer.paint();
        expect(layers().length).to.equal(count + 2);
        expect(
            viewer.show_issue({ ...issue, items: [{ uuid: "no" }] }),
        ).to.equal(false);
        expect(viewer.show_issue(issue)).to.equal(true);
        expect(viewer.show_issue(null)).to.equal(false);
        expect(layers().length).to.equal(count);
    });

    test("the scene has one arrow, at the place", () => {
        const drawn = items("via");
        const scene = issue_arrow_scene("PCB", "warning", issue_spot(drawn)!);
        expect(scene.channelId).to.equal(ISSUE_ARROW_CHANNEL);
        const arrows = scene.primitives.filter(
            (primitive) => "glyph" in primitive && primitive.glyph === "arrow",
        );
        expect(arrows.map((arrow) => arrow.anchor)).to.deep.equal([
            { kind: "world", x: 10, y: 20 },
        ]);
    });
});

suite("violation marker: sheet", () => {
    const sheet = new KicadSch(
        "i.kicad_sch",
        new SchematicParser().parse(`
(kicad_sch (version 20231120) (generator "eeschema") (uuid "root") (paper "A4")
  (lib_symbols)
  (wire (pts (xy 10 10) (xy 30 10)) (stroke (width 0) (type default)) (uuid "wire"))
  (wire (pts (xy 30 10) (xy 50 10)) (stroke (width 0) (type default)) (uuid "loose"))
  (label "A" (at 10 10 0) (effects (font (size 1.27 1.27))) (uuid "label"))
)`) as never,
    );
    const painted = {
        pin_stem: (uuid: string): [Vec2, Vec2] | undefined =>
            uuid === "pin" ? [new Vec2(1, 1), new Vec2(3, 1)] : undefined,
        bounds: (uuid: string) =>
            uuid === "label" ? new BBox(10, 8, 3, 2) : undefined,
        pin_ends: () => [],
    };
    const spot = (uuid: string) =>
        issue_spot(schematic_issue_items(sheet, painted, [{ uuid }]))!;

    test("a pin is marked at the end that connects", () => {
        expect(spot("pin").at.x).to.equal(3);
    });
    test("a label is marked where it is attached", () => {
        expect([spot("label").at.x, spot("label").at.y]).to.deep.equal([
            10, 10,
        ]);
    });
    test("a wire is marked at its loose end", () => {
        expect(spot("loose").at.x).to.equal(50);
    });
    test("an item of another sheet is not marked", () => {
        expect(spot("elsewhere")).to.equal(null);
    });
});
