/* eslint-disable require-unicode-regexp -- tsconfig targets ES2017, which cannot compile the v flag */

import { createMiddleware } from "hono/factory";

type CachePolicy = {
	/** Browser freshness, seconds. */
	maxAge: number;
	/** Shared-cache freshness, seconds. */
	sMaxAge: number;
	/** Seconds a shared cache may keep serving while it revalidates. */
	staleWhileRevalidate: number;
};

/**
 * Static GTFS answers change on the weekly feed publish, so a browser holds one
 * for an hour and a CDN for a day. ETag revalidation still catches a surprise
 * mid-window publish.
 */
const STATIC: CachePolicy = {
	maxAge: 3600,
	sMaxAge: 86_400,
	staleWhileRevalidate: 86_400,
};

/**
 * Realtime answers follow `FEED_TTL_MS` (15 s). A shared cache may hold one for
 * that window and serve it stale for a minute while a fresh copy downloads,
 * which is what keeps a sleeping origin out of the user's path.
 */
const REALTIME: CachePolicy = {
	maxAge: 10,
	sMaxAge: 15,
	staleWhileRevalidate: 60,
};

/** A timetable answer is fixed for its date and time parameters. */
const TIMETABLE: CachePolicy = {
	maxAge: 30,
	sMaxAge: 60,
	staleWhileRevalidate: 300,
};

/** Archive scans describe a window that is minutes old by nature. */
const ARCHIVE: CachePolicy = {
	maxAge: 60,
	sMaxAge: 300,
	staleWhileRevalidate: 600,
};

function policyFor(path: string): CachePolicy | undefined {
	if (/^\/v1\/stops\/[^/]+\/departures$/u.test(path)) return REALTIME;
	if (/^\/v1\/(arrivals|vehicles|alerts)(\/|$)/u.test(path)) return REALTIME;
	if (/^\/v1\/journey(\/|$)/u.test(path)) return TIMETABLE;
	if (/^\/v1\/analytics(\/|$)/u.test(path)) return ARCHIVE;
	if (/^\/v1\/(agencies|routes|stops|fares)(\/|$)/u.test(path)) return STATIC;

	return undefined;
}

/**
 * Freshness metadata for every `/v1` GET. `Cache-Control` is what a browser and
 * any shared cache read by default; `CDN-Cache-Control` lets an edge keep a
 * longer copy than the browser without a Cache Rule of its own.
 *
 * Registered before `etag()` so it also decorates the 304 that middleware
 * produces: a revalidation has to carry the freshness window too, or the next
 * request starts from nothing.
 */
export const cacheControl = createMiddleware(async (c, next) => {
	await next();

	// HEAD answers from the same GET route, and has to carry the metadata too.
	if (c.req.method !== "GET" && c.req.method !== "HEAD") return;

	const policy = policyFor(c.req.path);
	// Only a real answer is cacheable: 404s and 503s must stay retryable.
	if (!policy || (c.res.status !== 200 && c.res.status !== 304)) return;

	c.header(
		"Cache-Control",
		`public, max-age=${policy.maxAge}, s-maxage=${policy.sMaxAge}, stale-while-revalidate=${policy.staleWhileRevalidate}`
	);
	c.header(
		"CDN-Cache-Control",
		`max-age=${policy.sMaxAge}, stale-while-revalidate=${policy.staleWhileRevalidate}`
	);
	c.header("Vary", "Accept-Encoding");
});
