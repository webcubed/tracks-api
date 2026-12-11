import type { AgencyId } from "@/constants";
import type { Stops } from "@/types/static";
import { AGENCY_IDS } from "@/constants";
import { distanceMeters } from "@/lib/geo";
import { loadTable } from "@/lib/loadTable";
import {
	childIds,
	getStopRef,
	resolveStop,
	routesForStops,
	stopIndex,
} from "@/services/network";

export type ApiStop = {
	id: string;
	name: string;
	location: { lat: number; lon: number };
	geometry: { type: "Point"; coordinates: [number, number] };
	agency: string;
	routes: string[];
	/** Metres from the query point; set only by `?lat=&lon=&radius=`. */
	distance?: number;
	/** Only set when the feed says so; LIRR is the only one that ships it. */
	wheelchairAccessible?: boolean;
};

export type Proximity = { lat: number; lon: number; radius: number };

function toApi(
	agency: AgencyId,
	row: Stops,
	routes: Set<string> | undefined
): ApiStop {
	const lat = Number(row.stop_lat);
	const lon = Number(row.stop_lon);

	const stop: ApiStop = {
		id: row.stop_id,
		name: row.stop_name,
		location: { lat, lon },
		geometry: { type: "Point", coordinates: [lon, lat] },
		agency,
		routes: [...(routes ?? [])].toSorted((a, b) =>
			a.localeCompare(b, undefined, { numeric: true })
		),
	};

	// GTFS: "1" accessible, "2" not accessible, "0"/absent = no information.
	if (row.wheelchair_boarding === "1") stop.wheelchairAccessible = true;
	else if (row.wheelchair_boarding === "2") stop.wheelchairAccessible = false;

	return stop;
}

type Candidate = { feed: AgencyId; row: Stops; distance?: number };

function locationOf(row: Stops): { lat: number; lon: number } {
	return { lat: Number(row.stop_lat), lon: Number(row.stop_lon) };
}

/**
 * Stations and standalone stops, straight from the stops table. This is what
 * every listing and every proximity search starts from: the routes-per-stop
 * join is a separate question, asked later (or not at all).
 */
async function topLevelStops(feeds: readonly AgencyId[]): Promise<Candidate[]> {
	const rowsPerFeed = await Promise.all(
		feeds.map(async (feed) => loadTable(feed, "stops"))
	);

	return feeds.flatMap((feed, index) =>
		rowsPerFeed[index].flatMap((row) =>
			row.parent_station ? [] : [{ feed, row }]
		)
	);
}

/** The stops one route serves; the only filter that needs the route index. */
async function routeStops(
	feeds: readonly AgencyId[],
	route: string
): Promise<Candidate[]> {
	const indexes = await Promise.all(feeds.map(async (feed) => stopIndex(feed)));

	return feeds.flatMap((feed, position) => {
		const feedIndex = indexes[position];

		return feedIndex.topLevel.flatMap((row) =>
			feedIndex.routes.get(row.stop_id)?.has(route) ? [{ feed, row }] : []
		);
	});
}

/**
 * Stops for one feed or several (`?agency=subway,lirr`), optionally narrowed to
 * a route or to a radius around a point.
 *
 * Ranking a proximity search needs coordinates, not the routes calling at every
 * stop in the city: the distance filter runs before any route lookup, and then
 * only the stops being returned get one. Building all eight feeds' route
 * indexes for a radius answer cost ten seconds on a cold host.
 */
export async function getStops(
	agencies: readonly AgencyId[] | undefined,
	route?: string,
	near?: Proximity,
	includeRoutes = true
): Promise<ApiStop[]> {
	const feeds = agencies && agencies.length > 0 ? agencies : AGENCY_IDS;
	let candidates = route
		? await routeStops(feeds, route)
		: await topLevelStops(feeds);

	if (near) {
		const { lat, lon, radius } = near;
		candidates = candidates
			.map((candidate) => ({
				...candidate,
				distance: distanceMeters({ lat, lon }, locationOf(candidate.row)),
			}))
			.filter((candidate) => (candidate.distance ?? 0) <= radius)
			.toSorted((a, b) => (a.distance ?? 0) - (b.distance ?? 0));
	}

	const routes = includeRoutes
		? await routesForCandidates(
				feeds,
				candidates,
				near !== undefined && route === undefined
			)
		: new Map<AgencyId, Map<string, Set<string>>>();

	return candidates.map((candidate) => {
		const stop = toApi(
			candidate.feed,
			candidate.row,
			routes.get(candidate.feed)?.get(candidate.row.stop_id)
		);

		return candidate.distance === undefined
			? stop
			: { ...stop, distance: Math.round(candidate.distance) };
	});
}

/**
 * Route lists for the stops about to be returned. A proximity answer asks the
 * feed only about its handful of nearby stops; a full listing reads the feed's
 * route index once, which the release publishes as its own small table.
 */
async function routesForCandidates(
	feeds: readonly AgencyId[],
	candidates: readonly Candidate[],
	nearby: boolean
): Promise<Map<AgencyId, Map<string, Set<string>>>> {
	const index = new Map<AgencyId, Map<string, Set<string>>>();

	for (const feed of feeds) {
		const ids = candidates
			.filter((candidate) => candidate.feed === feed)
			.map((candidate) => candidate.row.stop_id);
		if (ids.length === 0) continue;

		let feedRoutes: Map<string, Set<string>>;
		if (nearby) {
			// eslint-disable-next-line no-await-in-loop -- one shared DuckDB connection
			feedRoutes = await routesForStops(feed, ids);
		} else {
			// eslint-disable-next-line no-await-in-loop -- one shared DuckDB connection
			const feedIndex = await stopIndex(feed);
			feedRoutes = feedIndex.routes;
		}

		index.set(feed, feedRoutes);
	}

	return index;
}

/** With `feed`, resolve the id from that feed alone (an LIRR Penn shadowed by
 * a colliding subway id becomes reachable). */
export async function getStop(
	id: string,
	feed?: AgencyId
): Promise<ApiStop | undefined> {
	const resolved = await resolveStop(id, feed);
	if (!resolved) return undefined;

	return toApi(resolved.agency, resolved.row, resolved.index.routes.get(id));
}

/**
 * Journey planning only needs a stop's resolved station identity and location;
 * it does not need its served-route list. Avoid the expensive all-stop-time
 * `routesByStop` joins just to resolve the two journey endpoints.
 */
export async function resolveJourneyStopIds(
	id: string,
	agency?: AgencyId
): Promise<ResolvedStopIds | undefined> {
	const feeds: readonly AgencyId[] = agency ? [agency] : AGENCY_IDS;
	for (const feed of feeds) {
		// eslint-disable-next-line no-await-in-loop
		const ref = await getStopRef(feed, id);
		if (!ref?.location) continue;
		const stop: ApiStop = {
			id: ref.id,
			name: ref.name,
			location: ref.location,
			geometry: {
				type: "Point",
				coordinates: [ref.location.lon, ref.location.lat],
			},
			agency: feed,
			routes: [],
		};
		return { agency: feed, stop, ids: [ref.id] };
	}

	return undefined;
}

export type ResolvedStopIds = {
	agency: AgencyId;
	stop: ApiStop;
	ids: string[];
};

/**
 * What `/v1/arrivals` needs from a stop: its response object, and every id a
 * feed may reference it by (GTFS-RT names platforms, like `127N` and `127S`).
 */
export async function resolveStopIds(
	id: string,
	feed?: AgencyId
): Promise<ResolvedStopIds | undefined> {
	const resolved = await resolveStop(id, feed);
	if (!resolved) return undefined;

	const { agency, index, row } = resolved;

	return {
		agency,
		stop: toApi(agency, row, index.routes.get(row.stop_id)),
		ids: [row.stop_id, ...childIds(index, row.stop_id)],
	};
}
