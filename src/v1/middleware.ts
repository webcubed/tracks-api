import type { AgencyId } from "@/constants";
import { isAgencyId } from "@/constants";
import { createMiddleware } from "hono/factory";

type AgencyVariables = {
	/** The first requested feed: what a single-feed caller reads. */
	agency?: AgencyId;
	/** Every requested feed, so `?agency=subway,lirr` is one request. */
	agencies: AgencyId[];
};

const NO_AGENCIES: AgencyId[] = [];

/**
 * `?agency=` takes one feed id or a comma-separated list. An id that isn't a
 * feed is reported by name, first offender wins, so the error for a single
 * value is word-for-word what it always was.
 */
function parseAgencies(
	query: string
): { agencies: AgencyId[] } | { unknown: string } {
	const ids = query
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean);
	const unknown = ids.find((id) => !isAgencyId(id));
	if (unknown !== undefined) return { unknown };

	// Dedupe, keeping the caller's order: `subway,subway` is one feed.
	return {
		agencies: [...new Set(ids.filter((id): id is AgencyId => isAgencyId(id)))],
	};
}

/**
 * Requires `?agency=<feed id>` (or a list) and exposes it as `c.get("agency")`
 * and `c.get("agencies")`.
 *
 * Feed ids are the keys of `AGENCIES` (`subway`, `lirr`, `bus_bx`, …), never
 * the GTFS `agency_id` values that live in the parquet `agency` table.
 */
export const requireAgency = createMiddleware<{
	Variables: AgencyVariables;
}>(async (c, next) => {
	const raw = c.req.query("agency");

	if (!raw) {
		return c.json(
			{
				error: {
					code: "MISSING_AGENCY",
					message: "Missing required query parameter 'agency'",
				},
			},
			400
		);
	}

	const parsed = parseAgencies(raw);

	if ("unknown" in parsed) {
		return c.json(
			{
				error: {
					code: "AGENCY_NOT_FOUND",
					message: `No agency found with id '${parsed.unknown}'`,
				},
			},
			404
		);
	}

	if (parsed.agencies.length === 0) {
		return c.json(
			{
				error: {
					code: "MISSING_AGENCY",
					message: "Missing required query parameter 'agency'",
				},
			},
			400
		);
	}

	c.set("agencies", parsed.agencies);
	c.set("agency", parsed.agencies[0]);
	return next();
});

/**
 * Optional `?agency=`: unset stays unset (`c.get("agency")` is `undefined`,
 * `c.get("agencies")` is empty), an id that isn't a feed is 404, same wording
 * as `requireAgency`.
 */
export const optionalAgency = createMiddleware<{
	Variables: AgencyVariables;
}>(async (c, next) => {
	const raw = c.req.query("agency");

	if (!raw) {
		c.set("agencies", NO_AGENCIES);
		return next();
	}

	const parsed = parseAgencies(raw);

	if ("unknown" in parsed) {
		return c.json(
			{
				error: {
					code: "AGENCY_NOT_FOUND",
					message: `No agency found with id '${parsed.unknown}'`,
				},
			},
			404
		);
	}

	c.set("agencies", parsed.agencies);
	c.set("agency", parsed.agencies[0]);
	return next();
});
