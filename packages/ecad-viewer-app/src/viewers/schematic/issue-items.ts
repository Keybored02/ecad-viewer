/** What an ERC violation's items look like on the open sheet. */
import { BBox, Vec2 } from "../../base/math";
import type { KicadSch } from "../../kicad";
import { box_area, type IssueItem, type IssueRef } from "../base/issue-marker";

/** Width of a lit wire, bus or pin, in mm. */
const LIT = 0.6;

/** What the painted sheet knows about its items. */
export interface IssueSheet {
    /** The line of a pin, its connected end last. */
    pin_stem(uuid: string): [Vec2, Vec2] | undefined;
    bounds(uuid: string): BBox | null | undefined;
    /** Every pin end on the sheet. */
    pin_ends(): Iterable<Vec2>;
}

const same = (a: Vec2, b: Vec2) => Math.hypot(a.x - b.x, a.y - b.y) < 0.01;

/** The end of a lone wire that nothing meets, or null when both do. */
function loose_end(
    document: KicadSch,
    sheet: IssueSheet,
    wire: { uuid: string; pts: Vec2[] },
): Vec2 | null {
    const ends = [
        ...sheet.pin_ends(),
        ...document.labels.map((label) => label.at.position),
        ...document.junctions.map((junction) => junction.at.position),
        ...document.no_connects.map((mark) => mark.at.position),
        ...document.sheets.flatMap((s) =>
            s.hierarchicalSheetPins.map((pin) => pin.at.position),
        ),
        ...document.wires.flatMap((other) =>
            other.uuid === wire.uuid ? [] : other.pts,
        ),
    ];
    const met = (p: Vec2) => ends.some((end) => same(end, p));
    const first = wire.pts[0]!;
    const last = wire.pts.at(-1)!;
    const start = met(first);
    const end = met(last);
    if (start === end) return null;
    return start ? last : first;
}

export function schematic_issue_items(
    document: KicadSch,
    sheet: IssueSheet,
    refs: readonly IssueRef[],
): IssueItem[] {
    return refs.flatMap(({ uuid }): IssueItem[] => {
        const wire = [...document.wires, ...document.buses].find(
            (item) => item.uuid === uuid,
        );
        if (wire && wire.pts.length > 1)
            return [
                {
                    uuid,
                    shapes: [{ kind: "stroke", points: wire.pts, width: LIT }],
                    outlined: false,
                    at:
                        (refs.length === 1 &&
                            loose_end(document, sheet, wire)) ||
                        undefined,
                },
            ];
        const entry = document.bus_entries.find((item) => item.uuid === uuid);
        if (entry) {
            const from = entry.at.position;
            return [
                {
                    uuid,
                    shapes: [
                        {
                            kind: "stroke",
                            points: [from, from.add(entry.size)],
                            width: LIT,
                        },
                    ],
                    outlined: false,
                },
            ];
        }
        const stem = sheet.pin_stem(uuid);
        if (stem)
            return [
                {
                    uuid,
                    shapes: [{ kind: "stroke", points: stem, width: LIT }],
                    outlined: false,
                    at: stem[1],
                },
            ];
        const box = sheet.bounds(uuid);
        if (!box?.valid) return [];
        // A label or a mark is wrong where it is attached.
        const attached = [...document.labels, ...document.no_connects].find(
            (item) => item.uuid === uuid,
        );
        return [
            {
                uuid,
                shapes: [box_area(box.grow(0.4))],
                outlined: true,
                at: attached?.at.position,
            },
        ];
    });
}
