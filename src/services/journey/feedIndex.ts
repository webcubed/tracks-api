import type { AgencyId } from "@/constants";
import type { TimelineRow } from "@/services/journey/types";
import { getJourneyIndexUrl, getStaticFeedUrl } from "@/constants";
import { memoize } from "@/lib/memoize";
import { runQuery, runStream } from "@/lib/parquet";
import { cachedParquet } from "@/lib/parquetCache";
import { clockOf } from "@/lib/time";

/**
 * One feed's timetable as flat typed arrays, streamed once from its
 * `_journey_timeline` parquet. Row objects and DuckDB native tables were
 * measured and rejected (gigabytes, and OOM at 256 MB); this is ~14 MB per
 * million rows. Rows stay grouped by trip in file order, so a trip is one
 * slice `tripStart[t]..tripStart[t+1]`; `byStop` is a CSR from stop to each
 * trip's first row there. Per-trip route/headsign/shape/service are interned
 * ints into string pools.
 */
export type FeedIndex = {
	agency: AgencyId;
	tripIds: string[];
	stopPool: string[];
	stopById: Map<string, number>;
	tripStart: Int32Array;
	tripRoute: Int32Array;
	tripHeadsign: Int32Array;
	tripShape: Int32Array;
	tripService: Int32Array;
	routePool: string[];
	headsignPool: string[];
	shapePool: string[];
	servicePool: string[];
	rowStop: Uint32Array;
	rowArrival: Int32Array;
	rowDeparture: Int32Array;
	/** Stop int → row indices into `rowStop`, grouped by `stopOffsets`. */
	stopOffsets: Int32Array;
	stopRows: Int32Array;
};

type Growable<T extends Int32Array | Uint32Array> = {
	values: T;
	length: number;
	push(value: number): void;
	freeze(): T;
};

function growable<T extends Int32Array | Uint32Array>(
	create: (capacity: number) => T,
	capacity: number
): Growable<T> {
	let values = create(capacity);
	let length = 0;
	return {
		get values() {
			return values;
		},
		get length() {
			return length;
		},
		push(value: number) {
			if (length >= values.length) {
				const next = create(values.length * 2);
				next.set(values);
				values = next;
			}

			values[length] = value;
			length++;
		},
		freeze() {
			// Share the grown buffer instead of copying it: the copy alone
			// pushed peak RSS past the 512 MB budget during a build.
			/* eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- buffer is T by construction */
			return (
				values.length === length ? values : values.subarray(0, length)
			) as T;
		},
	};
}

function pool(): {
	nos: Map<string, number>;
	names: string[];
	intern(value: string | undefined): number;
} {
	const nos = new Map<string, number>();
	const names: string[] = [];
	return {
		nos,
		names,
		intern(value: string | undefined = "") {
			const key = value;
			let id = nos.get(key);
			if (id === undefined) {
				id = names.length;
				nos.set(key, id);
				names.push(key);
			}

			return id;
		},
	};
}

async function buildFeedIndex(
	agency: AgencyId
): Promise<FeedIndex | undefined> {
	if (process.env.JOURNEY_INDEX === "0") return undefined;

	// All eight feeds are ~130 MB, too much to hold eagerly on a 512 MB host:
	// a feed builds on first use unless JOURNEY_INDEX_PREWARM=1.
	const startedAt = performance.now();
	const tripsUrl = await cachedParquet(getStaticFeedUrl(agency, "trips"));
	const serviceRows = await runQuery<{ trip_id: string; service_id: string }>(
		`SELECT CAST(trip_id AS VARCHAR) AS trip_id, CAST(service_id AS VARCHAR) AS service_id FROM read_parquet('${tripsUrl}')`
	);
	const serviceByTrip = new Map<string, string>();
	for (const row of serviceRows) serviceByTrip.set(row.trip_id, row.service_id);

	const timeline = await cachedParquet(getJourneyIndexUrl(agency, "timeline"));

	const stopPoolData = pool();
	const routePoolData = pool();
	const headsignPoolData = pool();
	const shapePoolData = pool();
	const servicePoolData = pool();

	const rowStop = growable((capacity) => new Uint32Array(capacity), 1_048_576);
	const rowArrival = growable(
		(capacity) => new Int32Array(capacity),
		1_048_576
	);
	const rowDeparture = growable(
		(capacity) => new Int32Array(capacity),
		1_048_576
	);
	// Start trips near subway size so freeze() can slice, not copy. The copy
	// is not the peak driver here (arrays share grown buffers); this only
	// avoids a second backing store per array.
	const tripStarts = growable((capacity) => new Int32Array(capacity), 131_072);
	const tripRoutes = growable((capacity) => new Int32Array(capacity), 131_072);
	const tripHeads = growable((capacity) => new Int32Array(capacity), 131_072);
	const tripShapes = growable((capacity) => new Int32Array(capacity), 131_072);
	const tripServices = growable(
		(capacity) => new Int32Array(capacity),
		131_072
	);

	const tripIds: string[] = [];
	const tripsSeen = new Set<string>();
	let currentTrip = "";

	await runStream(
		`SELECT CAST(trip_id AS VARCHAR) AS trip_id,
			CAST(stop_id AS VARCHAR) AS stop_id,
			CASE WHEN arrival_time = '' THEN -1 ELSE CAST(epoch(CAST(arrival_time AS INTERVAL)) AS INTEGER) END AS arrival_s,
			CASE WHEN departure_time = '' THEN -1 ELSE CAST(epoch(CAST(departure_time AS INTERVAL)) AS INTEGER) END AS departure_s,
			CAST(route_id AS VARCHAR) AS route_id,
			CAST(trip_headsign AS VARCHAR) AS trip_headsign,
			CAST(shape_id AS VARCHAR) AS shape_id
	 FROM read_parquet('${timeline}')`,
		[],
		(chunk) => {
			// DuckDB hands back `DuckDBValue[]`; the SELECT above fixes each
			// column's type, so these casts restate what SQL already promised.
			/* eslint-disable @typescript-eslint/no-unsafe-type-assertion, @typescript-eslint/no-restricted-types */
			const tripCol = chunk.getColumnValues(0) as Array<string | null>;
			const stopCol = chunk.getColumnValues(1) as Array<string | null>;
			const arrivalCol = chunk.getColumnValues(2) as Array<number | null>;
			const departureCol = chunk.getColumnValues(3) as Array<number | null>;
			const routeCol = chunk.getColumnValues(4) as Array<string | null>;
			const headsignCol = chunk.getColumnValues(5) as Array<string | null>;
			const shapeCol = chunk.getColumnValues(6) as Array<string | null>;
			/* eslint-enable @typescript-eslint/no-unsafe-type-assertion, @typescript-eslint/no-restricted-types */

			for (const [index, element] of tripCol.entries()) {
				const tripId = element ?? "";
				if (tripId !== currentTrip) {
					// The converter orders the file by trip, so a trip id seen
					// twice would mean the file stopped being grouped; fail the
					// build and let scans fall back to DuckDB instead of
					// silently splitting one trip in two.
					if (tripsSeen.has(tripId)) {
						throw new Error(`timeline for ${agency} is not grouped by trip`);
					}

					tripsSeen.add(tripId);
					currentTrip = tripId;
					tripIds.push(tripId);
					tripStarts.push(rowStop.length);
					tripRoutes.push(routePoolData.intern(routeCol[index] ?? undefined));
					tripHeads.push(
						headsignPoolData.intern(headsignCol[index] ?? undefined)
					);
					tripShapes.push(shapePoolData.intern(shapeCol[index] ?? undefined));
					tripServices.push(servicePoolData.intern(serviceByTrip.get(tripId)));
				}

				rowStop.push(stopPoolData.intern(stopCol[index] ?? undefined));
				rowArrival.push(arrivalCol[index] ?? -1);
				rowDeparture.push(departureCol[index] ?? -1);
			}
		}
	);

	tripStarts.push(rowStop.length);

	const stops = stopPoolData.names;
	const rowsStop = rowStop.freeze();
	const rowsArrival = rowArrival.freeze();
	const rowsDeparture = rowDeparture.freeze();
	const starts = tripStarts.freeze();

	// CSR over (trip, stop) first visits: count, prefix-sum, then fill.
	const visitStamp = new Int32Array(stops.length).fill(-1);
	const stopOffsets = new Int32Array(stops.length + 1);
	for (let trip = 0; trip < tripIds.length; trip++) {
		for (let row = starts[trip]; row < starts[trip + 1]; row++) {
			const stop = rowsStop[row];
			if (visitStamp[stop] !== trip) {
				visitStamp[stop] = trip;
				stopOffsets[stop + 1]++;
			}
		}
	}

	for (let stop = 0; stop < stops.length; stop++) {
		stopOffsets[stop + 1] += stopOffsets[stop];
	}

	const stopRows = new Int32Array(stopOffsets[stops.length]);
	const cursor = stopOffsets.slice(0, stops.length);
	visitStamp.fill(-1);
	for (let trip = 0; trip < tripIds.length; trip++) {
		for (let row = starts[trip]; row < starts[trip + 1]; row++) {
			const stop = rowsStop[row];
			if (visitStamp[stop] !== trip) {
				visitStamp[stop] = trip;
				stopRows[cursor[stop]++] = row;
			}
		}
	}

	if (process.env.TRACKS_DEBUG_TIME === "1") {
		console.info(
			`[journey] index ${agency}: ${tripIds.length} trips, ${rowsStop.length} rows, ${stops.length} stops, ${Math.round(performance.now() - startedAt)}ms`
		);
	}

	return {
		agency,
		tripIds,
		stopPool: stops,
		stopById: stopPoolData.nos,
		tripStart: starts,
		tripRoute: tripRoutes.freeze(),
		tripHeadsign: tripHeads.freeze(),
		tripShape: tripShapes.freeze(),
		tripService: tripServices.freeze(),
		routePool: routePoolData.names,
		headsignPool: headsignPoolData.names,
		shapePool: shapePoolData.names,
		servicePool: servicePoolData.names,
		rowStop: rowsStop,
		rowArrival: rowsArrival,
		rowDeparture: rowsDeparture,
		stopOffsets,
		stopRows,
	};
}

/**
 * Index cache, kept outside `memoize` on purpose: the hourly
 * `refreshMemoized()` rebuilds every endless cache at once, which would
 * rebuild this feed beside the old copy. A feed index is for the process
 * lifetime; a failed build resolves to `undefined` and scans use DuckDB.
 * Bus feeds build only when prewarmed, so a city plan never pulls every
 * borough timetable into RAM (the DuckDB fallback serves bus rounds).
 */
const indexes = new Map<AgencyId, Promise<FeedIndex | undefined>>();

export async function getFeedIndex(
	agency: AgencyId
): Promise<FeedIndex | undefined> {
	if (agency.startsWith("bus_") && process.env.JOURNEY_INDEX_PREWARM !== "1")
		return undefined;

	let pending = indexes.get(agency);
	if (!pending) {
		pending = buildFeedIndex(agency).catch((error: unknown) => {
			console.error(`journey index build failed for ${agency}:`, error);
			return undefined;
		});
		indexes.set(agency, pending);
	}

	return pending;
}

/** The service ids running for one schedule query, as an in-memory set. */
export const activeServiceSet = memoize(
	async (
		agency: AgencyId,
		service: { sql: string; parameters: string[] }
	): Promise<ReadonlySet<string>> => {
		const rows = await runQuery<{ service_id: string }>(
			`SELECT CAST(service_id AS VARCHAR) AS service_id FROM (${service.sql})`,
			...service.parameters
		);
		return new Set(rows.map((row) => row.service_id));
	},
	3_600_000,
	64,
	(agency, service) => `${agency}:${service.parameters.join(",")}`
);

/** Trip index owning `row`, by binary search over the sorted starts. */
function tripOfRow(index: FeedIndex, row: number): number {
	let low = 0;
	let high = index.tripIds.length - 1;
	while (low < high) {
		const middle = Math.floor((low + high + 1) / 2);
		if ((index.tripStart[middle] ?? 0) <= row) low = middle;
		else high = middle - 1;
	}

	return low;
}

/**
 * Timelines of trips boardable from `stopIds` in the window on an active
 * service, in file order (trip, then stop sequence) like the SQL it replaces.
 */
export function tripsFromIndex(
	index: FeedIndex,
	stopIds: readonly string[],
	window: { min: number; max: number },
	activeServices: ReadonlySet<string>
): Map<string, TimelineRow[]> {
	const serviceActive = new Uint8Array(index.servicePool.length);
	for (let id = 0; id < index.servicePool.length; id++) {
		serviceActive[id] = activeServices.has(index.servicePool[id] ?? "") ? 1 : 0;
	}

	const seen = new Int32Array(index.tripIds.length).fill(-1);
	const trips: number[] = [];

	for (const stopId of stopIds) {
		const stop = index.stopById.get(stopId);
		if (stop === undefined) continue;

		for (
			let entry = index.stopOffsets[stop] ?? 0;
			entry < (index.stopOffsets[stop + 1] ?? 0);
			entry++
		) {
			const row = index.stopRows[entry] ?? -1;
			const departure = index.rowDeparture[row] ?? -1;
			if (departure < window.min || departure > window.max) continue;

			const trip = tripOfRow(index, row);
			if (seen[trip] === 1) continue;
			seen[trip] = 1;
			if (serviceActive[index.tripService[trip] ?? -1] !== 1) continue;

			trips.push(trip);
		}
	}

	trips.sort((a, b) => a - b);

	const timelines = new Map<string, TimelineRow[]>();
	for (const trip of trips) {
		const routeId = index.routePool[index.tripRoute[trip] ?? -1] ?? "";
		const headsign = index.headsignPool[index.tripHeadsign[trip] ?? -1] ?? "";
		const shapeId = index.shapePool[index.tripShape[trip] ?? -1] ?? "";
		const rows: TimelineRow[] = [];
		for (
			let row = index.tripStart[trip] ?? 0;
			row < (index.tripStart[trip + 1] ?? 0);
			row++
		) {
			const arrival = index.rowArrival[row] ?? -1;
			const departure = index.rowDeparture[row] ?? -1;
			rows.push({
				trip_id: index.tripIds[trip] ?? "",
				stop_id: index.stopPool[index.rowStop[row] ?? -1] ?? "",
				arrival_time: arrival < 0 ? "" : clockOf(arrival),
				departure_time: departure < 0 ? "" : clockOf(departure),
				route_id: routeId,
				trip_headsign: headsign,
				shape_id: shapeId,
			});
		}

		timelines.set(index.tripIds[trip] ?? "", rows);
	}

	return timelines;
}
