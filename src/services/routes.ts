import type { AgencyId } from "@/constants";
import type { Routes } from "@/types/static";
import type { RouteBranch, RouteVariant } from "./routeBranches";
import { AGENCIES, getStaticFeedUrl } from "@/constants";
import { simplifyLine } from "@/lib/geo";
import { loadTable } from "@/lib/loadTable";
import { memoize } from "@/lib/memoize";
import { runQuery } from "@/lib/parquet";
import { findRouteBranches } from "./routeBranches";

/**
 * How much of a route's widest extent a shape may be missing and still count
 * as a full-length variant, in bounding-box degrees (~5.5 km). Comfortably
 * wider than the ~1.8 km Penn/Grand Central gap and far narrower than a
 * short-turn, which is typically tens of kilometres short.
 */
const SPAN_SLACK = 0.05;

/** Approximate metres per degree in New York, for small segment comparisons. */
const METERS_PER_DEGREE_LON = 84_200;
const METERS_PER_DEGREE_LAT = 111_320;

/** Regular branches; GTFS also carries short-lived reroutes for other routes. */
const BRANCHED_SUBWAY_ROUTES = new Set(["A"]);

/**
 * Grand Central Madison stop ids per feed. A shape that ends there is the
 * line a rider can actually board for Manhattan; a shape that ends at Penn
 * Station instead draws the same branch into the wrong terminal. LIRR shapes
 * end at the stop id in the timetable, so the endpoint is known per shape.
 */
const GRAND_CENTRAL_STOPS: Partial<Record<AgencyId, readonly string[]>> = {
	lirr: ["349"],
};

/**
 * One stop id list per route and terminal, for the shape pick below. Only
 * feeds with a Grand Central terminal need it.
 */
async function terminalStopIds(
	agency: AgencyId
): Promise<Map<string, string[]>> {
	const wanted = GRAND_CENTRAL_STOPS[agency];
	if (!wanted) return new Map();
	const rows = await loadTable(agency, "stops");
	const names = new Map<string, string>();
	for (const row of rows) names.set(row.stop_id, row.stop_name ?? "");
	const found = new Map<string, string[]>();
	for (const stopId of wanted) {
		const name = names.get(stopId);
		if (!name) continue;
		const ids = rows
			.filter((row) => row.stop_name === name)
			.map((row) => row.stop_id);
		if (ids.length > 0) found.set(stopId, ids);
	}

	return found;
}

/**
 * How far a kept vertex may sit from the drawn line: a metre, below what any
 * zoom this map offers can show, and a large fraction of the coordinate list.
 */
const SHAPE_TOLERANCE_METERS = 1;

export type ApiRoute = {
	id: string;
	agency: string;
	shortName: string;
	longName: string;
	type: string;
	color: string;
	textColor: string;
	shape?: GeoJsonLineString;
	/** Alignments the representative shape does not cover. */
	branches?: GeoJsonLineString[];
};

/** GeoJSON: coordinates are `[lon, lat]`. */
export type GeoJsonLineString = {
	type: "LineString";
	coordinates: Array<[number, number]>;
};

// DuckDB returns SQL NULL for routes with no geometry; `typeof` guards below.
type TripRow = { route_id: string; lon?: number; lat?: number };
type ShapeRow = {
	route_id: string;
	shape_id: string;
	trips: number;
	lon?: number;
	lat?: number;
};

type TripIndex = {
	/** Routes this feed actually runs. */
	routes: Set<string>;
	/** `route_id` → fullest polyline the route runs. */
	shapes: Map<string, Array<[number, number]>>;
	/** `route_id` → alignments outside the representative shape. */
	branches: Map<string, RouteBranch[]>;
};

function segmentMeters(from: [number, number], to: [number, number]): number {
	return Math.hypot(
		(to[0] - from[0]) * METERS_PER_DEGREE_LON,
		(to[1] - from[1]) * METERS_PER_DEGREE_LAT
	);
}

/**
 * GTFS shapes occasionally contain a single stray point that jumps away from
 * the alignment and immediately back, which draws a hairpin at street zoom.
 * Drop only short, near-180-degree detours; a real terminal reversal continues
 * away from the previous point instead of returning beside it.
 */
function cleanShape(points: Array<[number, number]>): Array<[number, number]> {
	const cleaned: Array<[number, number]> = [];
	for (const point of points) {
		const previous = cleaned.at(-1);
		if (previous?.[0] === point[0] && previous?.[1] === point[1]) continue;
		cleaned.push(point);
	}

	let changed = true;
	while (changed) {
		changed = false;
		let spike = -1;
		for (let index = 1; index < cleaned.length - 1; index += 1) {
			const previous = cleaned[index - 1];
			const point = cleaned[index];
			const next = cleaned[index + 1];
			const inbound = [point[0] - previous[0], point[1] - previous[1]] as const;
			const outbound = [next[0] - point[0], next[1] - point[1]] as const;
			const inboundX = inbound[0] * METERS_PER_DEGREE_LON;
			const inboundY = inbound[1] * METERS_PER_DEGREE_LAT;
			const outboundX = outbound[0] * METERS_PER_DEGREE_LON;
			const outboundY = outbound[1] * METERS_PER_DEGREE_LAT;
			const inboundMeters = Math.hypot(inboundX, inboundY);
			const outboundMeters = Math.hypot(outboundX, outboundY);
			const returnGap = segmentMeters(previous, next);
			if (inboundMeters === 0 || outboundMeters === 0) continue;
			const dot =
				(inboundX * outboundX + inboundY * outboundY) /
				(inboundMeters * outboundMeters);
			if (dot > -0.85 || returnGap > 150) continue;
			// Keep the last candidate. In a two-point zigzag the return point is
			// the later one, and removing it leaves the through alignment intact.
			spike = index;
		}

		if (spike > 0) {
			cleaned.splice(spike, 1);
			changed = true;
		}
	}

	return cleaned;
}

/**
 * Per feed: which routes have trips, plus one representative polyline each
 * (routes run several variants — local/express, different terminals — and the
 * spec shows a single LineString per route).
 *
 * Extent matters, because the most-*used* variant is often a short-turn that
 * truncates the route: the LIRR Montauk Branch runs 169 Babylon→Patchogue
 * short-turns against two full Penn→Montauk runs, so a pure trip-count pick
 * stops drawing a third of the way down the island.
 *
 * Extent alone is not enough either, and that is what `SPAN_SLACK` fixes.
 * Grand Central Madison sits ~1.8 km east of Penn Station, so every New York
 * terminal variant reaches ~1.8 km less far west and loses a raw "widest
 * shape" comparison — even on branches where Grand Central carries almost all
 * of the service (Oyster Bay 50 GCT trips to 3 Penn, Montauk 163 to 6, the
 * City Terminal Zone 253 to 4). Slack that terminal gap out of the ranking and
 * let trip count decide the rest, so the drawn line follows the terminal the
 * trains actually use while still covering the whole route.
 *
 * Routes are taken from `trips`, not from `routes.txt`: the five borough bus
 * feeds all ship the same 307-route table, of which each runs only its own
 * subset.
 */
const tripIndex = memoize(async (agency: AgencyId) => {
	const shapesUrl = getStaticFeedUrl(agency, "shapes");
	const tripsUrl = getStaticFeedUrl(agency, "trips");

	// Every parquet column is VARCHAR (convert.ts reads with all_varchar), so
	// coordinates and sequence both have to be cast before they sort. Span is
	// the bounding-box width plus height: cheap, and a faithful stand-in for
	// length on these overwhelmingly linear shapes. The LEFT JOINs keep routes
	// that have trips but no usable shape, and ties fall back to the
	// most-run variant and then the densest shape.
	const terminalStops = await terminalStopIds(agency);
	const terminalIds = [...terminalStops.values()].flat();
	const terminalPlaceholders = terminalIds.map(() => "?").join(", ");
	const terminalFilter =
		terminalIds.length > 0
			? `LEFT JOIN (SELECT DISTINCT trip_id FROM read_parquet('${getStaticFeedUrl(agency, "stop_times")}') WHERE stop_id IN (${terminalPlaceholders})) tg ON tg.trip_id = t.trip_id`
			: "";
	const rows = await runQuery<TripRow>(
		`WITH shape_stats AS (
			SELECT shape_id,
				count(*) AS points,
				(max(CAST(shape_pt_lon AS DOUBLE)) - min(CAST(shape_pt_lon AS DOUBLE)))
					+ (max(CAST(shape_pt_lat AS DOUBLE)) - min(CAST(shape_pt_lat AS DOUBLE))) AS span
			FROM read_parquet('${shapesUrl}')
			GROUP BY shape_id
		),
		route_shapes AS (
			SELECT t.route_id, t.shape_id, count(*) AS trips${terminalIds.length > 0 ? ", bool_or(tg.trip_id IS NOT NULL) AS serves_terminal" : ""}
			FROM read_parquet('${tripsUrl}') t
			${terminalFilter}
			GROUP BY t.route_id, t.shape_id
		),
		-- Shapes within SPAN_SLACK of the route's widest are "full length" as far
		-- as this pick is concerned; among them the busiest variant wins, which
		-- is what makes the drawn line follow the terminal and the pattern the
		-- service actually runs. A route whose shapes all lack geometry still
		-- qualifies, so it keeps its place in the index without a line.
		candidates AS (
			SELECT rs.route_id, rs.shape_id, rs.trips, ss.span, ss.points,
				${terminalIds.length > 0 ? "COALESCE(rs.serves_terminal, false) AS serves_terminal," : "false AS serves_terminal,"}
				max(ss.span) OVER (PARTITION BY rs.route_id) AS widest
			FROM route_shapes rs
			LEFT JOIN shape_stats ss ON ss.shape_id = rs.shape_id
		),
		representative AS (
			SELECT route_id, shape_id
			FROM (
				SELECT route_id, shape_id,
					row_number() OVER (
						PARTITION BY route_id
						-- A shape with geometry always beats one without, however
						-- often it is run: trips that carry no shape_id group into
						-- their own phantom "shape", and on routes like the
						-- 4, 6, 7, D and G that group outnumbers every real one.
						-- Ranking it first drew no line at all for those routes.
						--
						-- Terminal first: a full-length Grand Central shape beats a
						-- busier Penn Station shape of the same branch, because the
						-- drawn line must end where the trains end. Port Washington
						-- runs 101 trips to Penn against 62 to Grand Central, and
						-- trip count alone drew the red line into Penn and left
						-- Grand Central with no line at all.
						ORDER BY span IS NULL, serves_terminal DESC, trips DESC, span DESC, points DESC, shape_id
					) AS rank
				FROM candidates
				WHERE span IS NULL OR span >= widest - ${SPAN_SLACK}
			)
			WHERE rank = 1
		)
		SELECT t.route_id, CAST(s.shape_pt_lon AS DOUBLE) AS lon, CAST(s.shape_pt_lat AS DOUBLE) AS lat
		FROM representative t
		LEFT JOIN read_parquet('${shapesUrl}') s ON s.shape_id = t.shape_id
		ORDER BY t.route_id, CAST(s.shape_pt_sequence AS INTEGER)`,
		...terminalIds
	);

	const routes = new Set<string>();
	const shapes = new Map<string, Array<[number, number]>>();

	for (const row of rows) {
		routes.add(row.route_id);

		if (typeof row.lon !== "number" || typeof row.lat !== "number") continue;

		let points = shapes.get(row.route_id);
		if (!points) {
			points = [];
			shapes.set(row.route_id, points);
		}

		points.push([row.lon, row.lat]);
	}

	for (const [routeId, points] of shapes)
		shapes.set(routeId, cleanShape(points));

	const branches = new Map<string, RouteBranch[]>();
	if (agency === "subway") {
		const shapeRows = await runQuery<ShapeRow>(
			`SELECT t.route_id, s.shape_id, t.trips,
				CAST(s.shape_pt_lon AS DOUBLE) AS lon, CAST(s.shape_pt_lat AS DOUBLE) AS lat
			FROM (SELECT route_id, shape_id, count(*) AS trips
				FROM read_parquet('${tripsUrl}') GROUP BY route_id, shape_id) t
			JOIN read_parquet('${shapesUrl}') s ON s.shape_id = t.shape_id
			ORDER BY t.route_id, s.shape_id, CAST(s.shape_pt_sequence AS INTEGER)`
		);
		const variants = new Map<string, Map<string, RouteVariant>>();

		for (const row of shapeRows) {
			if (typeof row.lon !== "number" || typeof row.lat !== "number") continue;
			let routeShapes = variants.get(row.route_id);

			if (!routeShapes) {
				routeShapes = new Map();
				variants.set(row.route_id, routeShapes);
			}

			let variant = routeShapes.get(row.shape_id);

			if (!variant) {
				variant = { points: [], trips: row.trips };
				routeShapes.set(row.shape_id, variant);
			}

			variant.points.push([row.lon, row.lat]);
		}

		for (const [routeId, routeShapes] of variants) {
			if (!BRANCHED_SUBWAY_ROUTES.has(routeId)) continue;
			const representative = shapes.get(routeId);
			if (!representative) continue;
			const cleaned = [...routeShapes.values()].map((variant) => ({
				points: cleanShape(variant.points),
				trips: variant.trips,
			}));
			const found = findRouteBranches(representative, cleaned);
			if (found.length > 0) branches.set(routeId, found);
		}
	}

	return { routes, shapes, branches };
});

function toApi(
	agency: AgencyId,
	row: Routes,
	points?: Array<[number, number]>,
	branches?: RouteBranch[]
): ApiRoute {
	return {
		id: row.route_id,
		agency,
		shortName: row.route_short_name ?? "",
		longName: row.route_long_name,
		type: AGENCIES[agency].mode,
		color: hex(row.route_color),
		textColor: hex(row.route_text_color),
		shape: points
			? {
					type: "LineString",
					coordinates: simplifyLine(points, SHAPE_TOLERANCE_METERS),
				}
			: undefined,
		...(branches?.length
			? {
					branches: branches.map((coordinates) => ({
						type: "LineString" as const,
						coordinates: simplifyLine(coordinates, SHAPE_TOLERANCE_METERS),
					})),
				}
			: {}),
	};
}

function hex(color: string): string {
	return color ? `#${color}` : "";
}

const routeIndex = memoize(async (agency: AgencyId) => {
	const [rows, trips] = await Promise.all([
		loadTable(agency, "routes"),
		tripIndex(agency),
	]);
	const index = new Map<string, ApiRoute>();

	for (const row of rows) {
		if (!trips.routes.has(row.route_id)) continue;

		index.set(
			row.route_id,
			toApi(
				agency,
				row,
				trips.shapes.get(row.route_id),
				trips.branches.get(row.route_id)
			)
		);
	}

	return index;
});

export async function getRoutes(agency: AgencyId): Promise<ApiRoute[]> {
	const index = await routeIndex(agency);
	return [...index.values()];
}

export async function getRoute(
	agency: AgencyId,
	id: string
): Promise<ApiRoute | undefined> {
	const index = await routeIndex(agency);
	return index.get(id);
}
