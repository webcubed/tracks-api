import type { Point } from "@/lib/geo";
import { setTimeout as sleep } from "node:timers/promises";
import { distanceMeters } from "@/lib/geo";
import { getRoutes } from "@/services/routes";

/**
 * The named pieces of railroad the MTA's own feeds never describe: yards,
 * junctions, crossovers and signal boxes (which is what an interlocking looks
 * like from the outside). OpenStreetMap is the only source that carries them
 * with coordinates. A monthly GitHub Action snapshots them from Overpass;
 * serving that static snapshot keeps every API request fast and avoids putting
 * load on Overpass for ordinary map refreshes.
 */
/**
 * The monthly GitHub Action can point at a chosen Overpass instance; normal
 * API requests read the published snapshot and never call this endpoint.
 */
const OVERPASS_URL =
	process.env.OVERPASS_URL ?? "https://overpass-api.de/api/interpreter";

/**
 * The corridor query can wait in Overpass's queue before it runs, so the
 * client timeout has to cover the server's own 180 s query limit and that wait.
 */
const ATTEMPT_TIMEOUT_MS = 240_000;

/**
 * Overpass answers `429`/`502`/`503`/`504` while every query worker is busy and
 * its queue is full; its own 502 page asks clients to retry with exponential
 * backoff. A monthly job that gave up on the first one published nothing.
 */
const BUSY_STATUS = new Set([429, 502, 503, 504]);

/** The backoff the server asks for: 15 s, doubling, capped at two minutes. */
const RETRY_DELAY_MS = 15_000;
const MAX_RETRY_DELAY_MS = 120_000;

/**
 * How long one query may keep retrying a saturated server. Capacity refusals
 * arrive in under a second and clear unevenly — a short attempt budget skipped
 * two monthly snapshots — while a monthly job can afford a quarter of an hour.
 */
const RETRY_BUDGET_MS = 15 * 60_000;

/** The LIRR corridor: Penn and Grand Central out to Greenport and Montauk. */
const CORRIDOR = { south: 40.45, west: -74.05, north: 41.05, east: -71.8 };

/** Tags worth labelling, by OpenStreetMap's own vocabulary. */
const RAILWAY_TAGS = [
	"yard",
	"junction",
	"crossover",
	"depot",
	"turntable",
	"signal_box",
	"spur",
	"siding",
	"service_station",
];

/** How close to a live LIRR alignment a feature has to be to count as LIRR. */
const CORRIDOR_METRES = 400;

/**
 * Track ways collected for their rails rather than their name: main-line
 * track is already drawn from the GTFS shapes, so only the yard, siding,
 * spur and crossover ways that give a complex its shape are wanted.
 */
const UNNAMED_TRACK_TAGS = ["yard", "siding", "spur", "crossover"];

/** How close to a named feature an unnamed track way has to be to belong to it. */
const TRACK_ATTACH_METRES = 500;

/**
 * Railroads whose infrastructure shares the LIRR's corridor — the same ground,
 * a different operator — reported in OpenStreetMap's `operator` tag.
 */
const OTHER_OPERATORS = ["metro-north", "metronorth", "nj transit", "amtrak"];

/**
 * How much closer than the LIRR another line has to be before a feature is
 * read as belonging to it. Yards sit alongside more than one railway, and the
 * LIRR's own track is routinely within a few metres of a subway line, so only a
 * clear margin counts as "that is someone else's interlocking".
 */
const OTHER_RAILWAY_MARGIN_METRES = 60;

export type RailSection = {
	name: string;
	/**
	 * The OpenStreetMap tag the feature was mapped with, e.g. `yard`. `track`
	 * marks a track way — the unnamed rails collected under the named feature
	 * they belong to, or a named yard track such as "Babylon Yard Track 10" —
	 * that is drawn as rails rather than labelled as a place.
	 */
	kind: string;
	location: Point;
	/** Metres from the nearest point of a route's alignment. */
	distance: number;
	/** The way's polyline as GeoJSON `[lon, lat]` pairs, when it has one. */
	geometry?: Array<[number, number]>;
};

type OverpassElement = {
	type?: string;
	id?: number;
	lat?: number;
	lon?: number;
	center?: { lat?: number; lon?: number };
	geometry?: Array<{ lat?: number; lon?: number }>;
	tags?: Record<string, string>;
};

function isOverpassElement(value: unknown): value is OverpassElement {
	return typeof value === "object" && value !== null;
}

/** A way's polyline as GeoJSON `[lon, lat]` pairs; nodes have none. */
function polylineOf(
	element: OverpassElement
): Array<[number, number]> | undefined {
	const points = element.geometry?.filter(
		(point): point is { lat: number; lon: number } =>
			point.lat !== undefined && point.lon !== undefined
	);
	if (!points?.length) return undefined;

	const line: Array<[number, number]> = [];
	for (const point of points) line.push([point.lon, point.lat]);

	return line;
}

/** The middle of a polyline, standing in for the way's labelled location. */
function midpointOf(line: Array<[number, number]>): Point {
	const a = line[Math.floor((line.length - 1) / 2)];
	const b = line[Math.floor(line.length / 2)];

	return { lat: (a[1] + b[1]) / 2, lon: (a[0] + b[0]) / 2 };
}

/**
 * Shortest distance from a point to a polyline, by walking its segments in a
 * locally flat frame — the same approximation the app uses for headings.
 */
function distanceToLine(point: Point, line: Array<[number, number]>): number {
	if (line.length === 0) return Number.POSITIVE_INFINITY;
	if (line.length === 1)
		return distanceMeters(point, { lat: line[0][1], lon: line[0][0] });

	const shrink = Math.cos((point.lat * Math.PI) / 180);
	let closest = Number.POSITIVE_INFINITY;

	for (let index = 0; index < line.length - 1; index++) {
		const ax = (line[index][0] - point.lon) * shrink;
		const ay = line[index][1] - point.lat;
		const dx = (line[index + 1][0] - point.lon) * shrink - ax;
		const dy = line[index + 1][1] - point.lat - ay;
		const lengthSquared = dx * dx + dy * dy;
		const t =
			lengthSquared === 0
				? 0
				: Math.min(1, Math.max(0, -(ax * dx + ay * dy) / lengthSquared));
		const px = ax + dx * t;
		const py = ay + dy * t;
		// One degree of latitude is ~111 km; longitude was already shrunk.
		const metres = Math.hypot(px, py) * 111_000;
		if (metres < closest) closest = metres;
	}

	return closest;
}

/** The server is saturated rather than the query being wrong: worth retrying. */
class OverpassBusyError extends Error {
	readonly status: number;

	constructor(status: number) {
		super(`responded ${status}`);
		this.status = status;
	}
}

/** One Overpass query, with the identifying agent its usage policy asks for. */
async function askOverpass(url: string, query: string): Promise<unknown> {
	let response: Response;
	try {
		response = await fetch(url, {
			body: new URLSearchParams({ data: query }),
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				"user-agent": "tracks-api/1.0 (LIRR track section labels)",
			},
			method: "POST",
			signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
		});
	} catch (error) {
		throw new Error(
			`request failed: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error }
		);
	}

	if (BUSY_STATUS.has(response.status))
		throw new OverpassBusyError(response.status);
	if (response.status >= 300) throw new Error(`responded ${response.status}`);

	return response.json();
}

const BOX = `${CORRIDOR.south},${CORRIDOR.west},${CORRIDOR.north},${CORRIDOR.east}`;

/**
 * One tag query per key rather than one per value: nine exact statements per
 * type pushed the corridor scan past Overpass's time limit, and a value regex
 * still reads only elements that carry the key at all.
 */
function tagAlternation(tags: string[]): string {
	return `^(${tags.join("|")})$`;
}

/**
 * The named features worth labelling: yards, junctions, crossovers, signal
 * boxes and the rest of `RAILWAY_TAGS`, plus named railway landuse. Nodes
 * answer as points, `out geom` gives every way its polyline.
 */
export function namedQuery(): string {
	const kinds = tagAlternation(RAILWAY_TAGS);

	return `[out:json][timeout:180];\n(\n  way["railway"~"${kinds}"]["name"](${BOX});\n  node["railway"~"${kinds}"]["name"](${BOX});\n  way["landuse"="railway"]["name"](${BOX});\n);\nout geom;`;
}

/**
 * The unnamed rails of yards and sidings, in the corridor rather than around
 * the named features: a set-qualified `around` over a corridor's worth of
 * labels is what timed the query out. The 500 m match to a named feature
 * happens in `trackWaysFor` once both payloads are in hand.
 */
export function trackQuery(): string {
	const kinds = tagAlternation(UNNAMED_TRACK_TAGS);

	return `[out:json][timeout:180];\n(\n  way["railway"~"${kinds}"](${BOX});\n  way["railway"="rail"]["service"="yard"](${BOX});\n);\nout geom;`;
}

/**
 * One query, with the backoff Overpass asks for when its workers are all busy.
 * The wait doubles between attempts until the budget runs out; a query the
 * server rejected for its own reasons is never retried.
 */
async function askOverpassForSections(
	query: string,
	deadline = Date.now() + RETRY_BUDGET_MS,
	attempt = 0
): Promise<unknown> {
	try {
		return await askOverpass(OVERPASS_URL, query);
	} catch (error) {
		const wait = Math.min(RETRY_DELAY_MS * 2 ** attempt, MAX_RETRY_DELAY_MS);
		if (!(error instanceof OverpassBusyError) || Date.now() + wait > deadline)
			throw error;

		console.warn(
			`Overpass ${error.status}; retrying in ${Math.round(wait / 1000)}s`
		);
		await sleep(wait);

		return askOverpassForSections(query, deadline, attempt + 1);
	}
}

/**
 * The features in an Overpass payload, ignoring anything unexpected in it. A
 * timed-out or out-of-memory query still answers HTTP 200, with the reason in
 * `remark` and no elements; taking that as an empty result is how an empty
 * snapshot got written.
 */
function overpassElements(payload: unknown): OverpassElement[] {
	if (typeof payload !== "object" || payload === null)
		throw new Error("OpenStreetMap returned an unexpected payload");

	const { elements, remark } = payload as {
		elements?: unknown;
		remark?: unknown;
	};
	if (typeof remark === "string" && remark)
		throw new Error(`OpenStreetMap: ${remark}`);

	return Array.isArray(elements)
		? elements.filter((element) => isOverpassElement(element))
		: [];
}

export type Alignments = {
	/** LIRR routes: a feature this close is a candidate. */
	lirr: Array<Array<[number, number]>>;
	/** Subway routes, which share the corridor at Queens and Brooklyn yards. */
	other: Array<Array<[number, number]>>;
};

function shapesOf(
	routes: Awaited<ReturnType<typeof getRoutes>>
): Array<Array<[number, number]>> {
	const lines: Array<Array<[number, number]>> = [];
	for (const route of routes) {
		const coordinates = route.shape?.coordinates;
		if (coordinates?.length) lines.push(coordinates);
	}

	return lines;
}

/** The alignments the proximity test compares a feature against. */
async function alignments(): Promise<Alignments> {
	const [lirr, subway] = await Promise.all([
		getRoutes("lirr"),
		getRoutes("subway"),
	]);

	return { lirr: shapesOf(lirr), other: shapesOf(subway) };
}

function nearestMetres(
	point: Point,
	lines: Array<Array<[number, number]>>
): number {
	let closest = Number.POSITIVE_INFINITY;
	for (const line of lines)
		closest = Math.min(closest, distanceToLine(point, line));

	return closest;
}

/**
 * One map label, or nothing when the feature is not the LIRR's. The corridor
 * covers Metro-North, NJ Transit and subway yards as well, and three tests are
 * needed to tell them apart: the operator a mapper recorded, whether an LIRR
 * route runs within the corridor of it at all, and whether another railway is
 * plainly the closer one.
 */
function sectionFor(
	element: OverpassElement,
	lines: Alignments
): { key: string; section: RailSection } | undefined {
	const name = element.tags?.name?.trim();
	// `out geom` sends a way's polyline but no `center`, so a way stands at
	// the middle of its own line.
	const geometry = polylineOf(element);
	const midpoint = geometry ? midpointOf(geometry) : undefined;
	const lat = element.center?.lat ?? element.lat ?? midpoint?.lat;
	const lon = element.center?.lon ?? element.lon ?? midpoint?.lon;
	if (!name || lat === undefined || lon === undefined) return undefined;

	const operator = element.tags?.operator?.toLowerCase() ?? "";
	if (OTHER_OPERATORS.some((name) => operator.includes(name))) return undefined;

	const location: Point = { lat, lon };
	const distance = nearestMetres(location, lines.lirr);
	if (distance > CORRIDOR_METRES) return undefined;

	// Metro-North's `CP 1` sits 300 m from the LIRR's Grand Central approach,
	// and a subway yard can abut a branch for a mile without being the LIRR's.
	const otherDistance = nearestMetres(location, lines.other);
	if (distance > otherDistance + OTHER_RAILWAY_MARGIN_METRES) return undefined;

	return {
		// The same yard is often both a way and an area, and a junction both a
		// node and a signal box: one label per name per place.
		key: `${name.toLowerCase()}@${lat.toFixed(3)},${lon.toFixed(3)}`,
		section: {
			name,
			// The tag the label came from. A yard is routinely mapped as rail
			// landuse as well as by its railway tag, and the two are deduped into
			// one label, so the less specific of the two is named as such.
			//
			// A named `railway=rail` way is not a place at all: it is one of a
			// yard's own tracks, mapped with the name the railroad knows it by
			// ("Babylon Yard Track 10"). Labelling those put 257 points on the
			// map for rails that are drawn anyway, so they count as rails.
			kind:
				element.tags?.railway === "rail"
					? "track"
					: (element.tags?.railway ?? "landuse"),
			location,
			distance: Math.round(distance),
			...(geometry ? { geometry } : {}),
		},
	};
}

/**
 * The unnamed track ways of a yard or siding — `railway=rail` with
 * `service=yard`, or the yard/siding/spur/crossover ways themselves. They
 * carry no `name` or `ref` to label, and exist here for the rails they draw.
 */
function isTrackWay(element: OverpassElement): boolean {
	const tags = element.tags ?? {};
	if (tags.name?.trim() || tags.ref?.trim()) return false;
	if (tags.railway === "rail") return tags.service === "yard";

	return UNNAMED_TRACK_TAGS.includes(tags.railway ?? "");
}

/**
 * The named feature a track way belongs to: whichever label its middle runs
 * under. The middle (not the nearest point) keeps a long track with one end
 * near a signal box attached to the yard it actually lies in.
 */
function ownerOf(
	midpoint: Point,
	named: Map<string, RailSection>
): RailSection | undefined {
	let owner: RailSection | undefined;
	let closest = TRACK_ATTACH_METRES;

	for (const section of named.values()) {
		const metres = distanceMeters(midpoint, section.location);
		if (metres < closest) {
			closest = metres;
			owner = section;
		}
	}

	return owner;
}

/** Track rails under their named feature, one entry per way. */
function trackWaysFor(
	elements: OverpassElement[],
	named: Map<string, RailSection>,
	lines: Alignments
): RailSection[] {
	const byWayId = new Map<number, RailSection>();

	for (const element of elements) {
		if (!isTrackWay(element)) continue;
		const geometry = polylineOf(element);
		if (!geometry || element.id === undefined) continue;
		const midpoint = midpointOf(geometry);
		const owner = ownerOf(midpoint, named);
		if (!owner) continue;

		byWayId.set(element.id, {
			name: owner.name,
			kind: "track",
			location: midpoint,
			distance: Math.round(nearestMetres(midpoint, lines.lirr)),
			geometry,
		});
	}

	return [...byWayId.values()];
}

/**
 * The label set from raw Overpass elements: named features with their
 * polylines, plus the unnamed track ways of the complex each belongs to
 * (`kind: "track"`) so the rails themselves reach the map. Pure — the network
 * side of `fetchRailSections` stays around it — so a test can feed it a
 * payload without a live Overpass.
 */
export function sectionsFromElements(
	elements: OverpassElement[],
	lines: Alignments
): RailSection[] {
	const byNameAndPlace = new Map<string, RailSection>();
	for (const element of elements) {
		const found = sectionFor(element, lines);
		if (!found) continue;

		// The railway-tagged feature is the more specific label, so it wins over
		// the landuse one however the server happened to order them.
		const existing = byNameAndPlace.get(found.key);
		if (!existing || existing.kind === "landuse")
			byNameAndPlace.set(found.key, found.section);
	}

	return [
		...byNameAndPlace.values(),
		...trackWaysFor(elements, byNameAndPlace, lines),
	].toSorted((a, b) => a.name.localeCompare(b.name));
}

/**
 * Named rail features in the corridor, straight from Overpass, each with the
 * polyline it was mapped with, plus the unnamed track ways of the complex it
 * belongs to (`kind: "track"`) so the rails themselves reach the map.
 */
export async function fetchRailSections(): Promise<RailSection[]> {
	// The alignments are read from the static GTFS parquet, so they load while
	// the first Overpass query runs. The two Overpass queries stay sequential:
	// the instance is shared and asks not to be hit in parallel.
	const linesPromise = alignments();
	const named = overpassElements(await askOverpassForSections(namedQuery()));
	const tracks = overpassElements(await askOverpassForSections(trackQuery()));
	const lines = await linesPromise;

	return sectionsFromElements([...named, ...tracks], lines);
}

/** Public static snapshot, regenerated monthly by `.github/workflows/update-rail-sections.yml`. */
const STATIC_SECTIONS_URL =
	process.env.RAIL_SECTIONS_URL ??
	"https://github.com/webcubed/tracks-api/releases/download/latest-rail-sections/rail-sections.json";

/**
 * Curated fallback of major LIRR yards, junctions, and interlockings along the
 * railroad's alignments (with OpenStreetMap coordinates and distances), served
 * when the monthly GitHub release snapshot has not been published yet.
 */
const FALLBACK_SECTIONS_RAW: Array<[string, string, number, number, number]> = [
	["Harold Interlocking", "junction", 40.7469, -73.9303, 12],
	["Sunnyside Yard", "yard", 40.7484, -73.9261, 45],
	["West Side Yard", "yard", 40.7547, -74.0038, 20],
	["Jay Interlocking", "junction", 40.6997, -73.8124, 8],
	["Hall Interlocking", "junction", 40.6989, -73.8038, 10],
	["Dunton Interlocking", "junction", 40.6939, -73.8295, 15],
	["Hillside Facility", "yard", 40.7068, -73.7755, 32],
	["Morris Park Yard", "yard", 40.6968, -73.8235, 28],
	["Queens Interlocking", "junction", 40.7174, -73.7363, 11],
	["Floral Park Junction", "junction", 40.7246, -73.7064, 14],
	["Nassau Interlocking", "junction", 40.7403, -73.6406, 9],
	["Divide Interlocking", "junction", 40.7671, -73.5262, 10],
	["Valley Interlocking", "junction", 40.6615, -73.7047, 12],
	["Lead Interlocking", "junction", 40.6194, -73.6632, 18],
	["Long Beach Yard", "yard", 40.5893, -73.6648, 25],
	["Babylon Yard", "yard", 40.7005, -73.3242, 41],
	["Wantagh Yard", "yard", 40.673, -73.51, 15],
	["Ronkonkoma Yard", "yard", 40.808, -73.1059, 35],
	["Port Jefferson Yard", "yard", 40.9347, -73.0532, 22],
	["Port Washington Yard", "yard", 40.8293, -73.6874, 19],
	["Oyster Bay Yard", "yard", 40.8749, -73.5316, 24],
	["Speonk Yard", "yard", 40.8213, -72.7048, 30],
	["Montauk Yard", "yard", 41.0467, -71.9544, 27],
	["Richmond Hill Yard", "yard", 40.6976, -73.8351, 38],
	["Arch Street Shop", "depot", 40.7445, -73.9478, 52],
];

const FALLBACK_SECTIONS: RailSection[] = FALLBACK_SECTIONS_RAW.map(
	([name, kind, lat, lon, distance]) => ({
		name,
		kind,
		location: { lat, lon },
		distance,
	})
);

function isRailSection(value: unknown): value is RailSection {
	if (typeof value !== "object" || value === null) return false;
	if (!("name" in value) || !("kind" in value) || !("location" in value))
		return false;
	if (!("distance" in value)) return false;
	const { name, kind, location, distance } = value;
	if (typeof location !== "object" || location === null) return false;
	if (!("lat" in location) || !("lon" in location)) return false;
	return (
		typeof name === "string" &&
		typeof kind === "string" &&
		typeof location.lat === "number" &&
		typeof location.lon === "number" &&
		typeof distance === "number"
	);
}

/**
 * One cached read per API process. No Overpass request is made on a map load;
 * the monthly job owns fetching and publishing the data.
 */
const SECTIONS_CACHE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The curated fallback stands in for a snapshot that has not been published
 * yet, and the monthly job can publish one any day. Caching that stand-in for
 * a month would hide the first real snapshot until the next restart.
 */
const FALLBACK_CACHE_MS = 10 * 60_000;

type SectionsSnapshot = { sections: RailSection[]; published: boolean };

let sectionsCache:
	{ loadedAt: number; published: boolean; sections: RailSection[] } | undefined;
let sectionsRequest: Promise<SectionsSnapshot> | undefined;

export async function getRailSections(): Promise<RailSection[]> {
	const cached = sectionsCache;
	if (cached) {
		const ttl = cached.published ? SECTIONS_CACHE_MS : FALLBACK_CACHE_MS;
		if (Date.now() - cached.loadedAt < ttl) return cached.sections;
	}

	// Concurrent callers share the in-flight load; a rejection clears it so the
	// next caller tries again.
	sectionsRequest ??= loadRailSectionsSnapshot()
		.then((snapshot) => {
			sectionsCache = { loadedAt: Date.now(), ...snapshot };
			return snapshot;
		})
		.finally(() => {
			sectionsRequest = undefined;
		});

	const snapshot = await sectionsRequest;

	return snapshot.sections;
}

async function loadRailSectionsSnapshot(): Promise<SectionsSnapshot> {
	const response = await fetch(STATIC_SECTIONS_URL, {
		signal: AbortSignal.timeout(10_000),
	});
	if (response.status === 404 && !process.env.RAIL_SECTIONS_URL) {
		return { sections: FALLBACK_SECTIONS, published: false };
	}

	if (!response.ok)
		throw new Error(`Track sections snapshot returned HTTP ${response.status}`);

	const payload: unknown = await response.json();
	if (typeof payload !== "object" || payload === null)
		throw new Error("Track sections snapshot is malformed");
	if (!("data" in payload))
		throw new Error("Track sections snapshot has no data array");
	const { data } = payload;
	if (!Array.isArray(data) || !data.every((section) => isRailSection(section)))
		throw new Error("Track sections snapshot has invalid data");

	return { sections: data, published: true };
}
