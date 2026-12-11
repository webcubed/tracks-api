export type Point = { lat: number; lon: number };

const METERS_PER_DEGREE_LAT = 111_320;

/** Great-circle distance in metres. */
export function distanceMeters(from: Point, to: Point): number {
	const lat = ((to.lat - from.lat) * Math.PI) / 180;
	const lon = ((to.lon - from.lon) * Math.PI) / 180;
	const h =
		Math.sin(lat / 2) ** 2 +
		Math.cos((from.lat * Math.PI) / 180) *
			Math.cos((to.lat * Math.PI) / 180) *
			Math.sin(lon / 2) ** 2;

	return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

/**
 * Ramer–Douglas–Peucker for a `[lon, lat]` line, with distances measured in
 * metres on a locally flat frame (the same approximation `services/sections`
 * uses). A one-metre tolerance drops points no reader can see at any zoom the
 * map offers, and keeps every endpoint and every turn.
 */
export function simplifyLine(
	points: ReadonlyArray<readonly [number, number]>,
	toleranceMeters: number
): Array<[number, number]> {
	if (points.length <= 2) return points.map((point) => [point[0], point[1]]);

	const keep = new Uint8Array(points.length);
	keep[0] = 1;
	keep[points.length - 1] = 1;
	const spans: Array<[number, number]> = [[0, points.length - 1]];

	while (spans.length > 0) {
		const span = spans.pop();
		if (!span) break;

		const [first, last] = span;
		const start = points[first];
		const end = points[last];
		const scaleLon =
			Math.cos((start[1] * Math.PI) / 180) * METERS_PER_DEGREE_LAT;
		const endX = (end[0] - start[0]) * scaleLon;
		const endY = (end[1] - start[1]) * METERS_PER_DEGREE_LAT;
		const lengthSquared = endX * endX + endY * endY;

		let furthest = -1;
		let furthestMeters = 0;

		for (let index = first + 1; index < last; index += 1) {
			const point = points[index];
			const x = (point[0] - start[0]) * scaleLon;
			const y = (point[1] - start[1]) * METERS_PER_DEGREE_LAT;
			const along =
				lengthSquared === 0
					? 0
					: Math.min(1, Math.max(0, (x * endX + y * endY) / lengthSquared));
			const metres = Math.hypot(x - endX * along, y - endY * along);

			if (metres > furthestMeters) {
				furthestMeters = metres;
				furthest = index;
			}
		}

		if (furthest > 0 && furthestMeters > toleranceMeters) {
			keep[furthest] = 1;
			spans.push([first, furthest], [furthest, last]);
		}
	}

	return points.flatMap((point, index) =>
		keep[index] === 1 ? [[point[0], point[1]] as [number, number]] : []
	);
}
