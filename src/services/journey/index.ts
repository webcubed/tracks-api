import type {
	ApiJourney,
	JourneyMode,
	JourneyPreference,
	Search,
} from "@/services/journey/types";
import type { ResolvedStopIds } from "@/services/stops";
import { distanceMeters } from "@/lib/geo";
import { memoize } from "@/lib/memoize";
import { clockSeconds } from "@/lib/time";
import { admit, drainWalks } from "@/services/journey/labels";
import { rankDestinations, renderItineraries } from "@/services/journey/render";
import { boardRound, stationGrids } from "@/services/journey/scan";
import { MAX_RIDES, RAIL_FEEDS, rideFeedsFor } from "@/services/journey/types";
import { transferIndex } from "@/services/network";

export type {
	ApiJourney,
	Journey,
	JourneyIntermediateStop,
	JourneyLeg,
	JourneyMode,
	JourneyPreference,
	JourneyStep,
} from "@/services/journey/types";

/**
 * Earliest-arrival journeys on the static timetable: a round-based scan (one
 * round per ride, up to four rides), returning the best 5 by arrival or user
 * preference (`fastest`, `fewerTransfers`, `lessWalking`) with distinct route
 * patterns preferred so one popular connection does not hide every other way
 * across the network.
 *
 * Transfers match at station level: the platforms of one station count as one
 * transfer point, in-complex edges use `transfers.txt` times, and street
 * transfers use realistic walking distance and duration (500-600 m max). Every
 * reached feed can board rides, buses included, so a bus can be part of a
 * rail-to-subway trip even when neither endpoint is a bus stop. Both `legs`
 * (rides only) and `steps` (ordered rides + explicit walk/transfer steps) are
 * returned on every itinerary.
 */
type PlanOptions = {
	date: string;
	time: string;
	preference?: JourneyPreference;
	modes?: ReadonlySet<JourneyMode>;
};

async function plan(
	from: ResolvedStopIds,
	to: ResolvedStopIds,
	options: PlanOptions
): Promise<ApiJourney> {
	const { date, time, preference = "fastest", modes } = options;
	const base = {
		from: { id: from.stop.id, name: from.stop.name },
		to: { id: to.stop.id, name: to.stop.name },
		date,
		time,
	};

	// Already at the destination (or its platform across the same complex):
	// nothing sensible to plan, and the scan would happily ride one stop away
	// and come back for it.
	if (distanceMeters(from.stop.location, to.stop.location) < 100) {
		return { ...base, itineraries: [] };
	}

	const feeds = rideFeedsFor(modes);
	const allowedFeeds = new Set(feeds);

	const [network, transferIndexes] = await Promise.all([
		stationGrids(),
		Promise.all(
			RAIL_FEEDS.map(async (feed) => [feed, await transferIndex(feed)] as const)
		),
	]);
	const transfers = new Map(transferIndexes);
	const search: Search = {
		labels: new Map(),
		walkQueue: [],
		grids: network.grids,
		stationsById: network.byId,
		transfers,
		destKey: `${to.agency}:${to.stop.id}`,
		destLocation: to.stop.location,
		allowedFeeds,
	};

	admit(search, {
		feed: from.agency,
		station: from.stop.id,
		lat: from.stop.location.lat,
		lon: from.stop.location.lon,
		arrival: clockSeconds(time),
		rides: 0,
		walkSeconds: 0,
		walkMeters: 0,
		pattern: "",
		round: 0,
		via: { kind: "start" },
	});
	drainWalks(search);

	const startedAt = performance.now();
	// Rounds must run in order: each one rides from the labels the previous
	// round produced, so the awaits are the algorithm.
	for (let round = 1; round <= MAX_RIDES; round++) {
		// eslint-disable-next-line no-await-in-loop
		const added = await boardRound(search, round, feeds, date);
		if (process.env.TRACKS_DEBUG_TIME === "1") {
			console.info(
				`[journey] round ${round}: +${added} labels, ${Math.round(performance.now() - startedAt)}ms total`
			);
		}

		if (added === 0) break;
	}

	const renderStartedAt = performance.now();
	const itineraries = await renderItineraries(
		rankDestinations(search, preference)
	);
	if (process.env.TRACKS_DEBUG_TIME === "1") {
		console.info(
			`[journey] render ${Math.round(performance.now() - renderStartedAt)}ms, plan ${Math.round(performance.now() - startedAt)}ms, ${itineraries.length} itineraries`
		);
	}

	return { ...base, itineraries };
}

/**
 * A request scans 11-13 timetable windows and rides every trip it finds, and a
 * single scan's rows are tens of megabytes, so scans cannot all be held at
 * once on a 512 MB host. The rendered answer is ~10 KB and is fully determined
 * by the endpoints, date, time and filters (the planner reads the static
 * timetable only), so repeats and concurrent identical searches reuse it.
 *
 * The key buckets time to the scan's own five-minute window (see
 * services/journey/scan.ts), so 14:32:10 and 14:32:45 share one plan instead
 * of two. The first departure a rider can catch depends on the exact second,
 * however, so the returned itineraries are good from the bucket start until
 * the next departure passes: that is the answer a rider asked for when they
 * tapped within this bucket.
 */
const planMemo = memoize(plan, 5 * 60_000, 64, (from, to, options) =>
	JSON.stringify([
		from.agency,
		from.stop.id,
		to.agency,
		to.stop.id,
		options.date,
		bucketTime(options.time),
		options.preference ?? "fastest",
		[...(options.modes ?? [])].toSorted(),
	])
);

/** Five minute bucket start of an `HH:MM:SS` clock. */
function bucketTime(time: string): string {
	const seconds = clockSeconds(time);
	const bucket = Math.floor(seconds / 300) * 300;
	const hours = Math.floor(bucket / 3600);
	const minutes = Math.floor((bucket % 3600) / 60);
	return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:00`;
}

export async function planJourney(
	from: ResolvedStopIds,
	to: ResolvedStopIds,
	options: PlanOptions
): Promise<ApiJourney> {
	return planMemo(from, to, options);
}
