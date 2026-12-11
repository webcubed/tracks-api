import { getRoute, getRoutes } from "@/services/routes";
import { requireAgency } from "@/v1/middleware";
import { Hono } from "hono";

export const routes = new Hono();

/** `?agency=subway,lirr` answers both feeds in one response. */
routes.get("/", requireAgency, async (c) => {
	const lists = await Promise.all(
		c.get("agencies").map(async (agency) => getRoutes(agency))
	);

	return c.json({ data: lists.flat() });
});

routes.get("/:id", requireAgency, async (c) => {
	const id = c.req.param("id");
	const found = await Promise.all(
		c.get("agencies").map(async (agency) => getRoute(agency, id))
	);
	// A route id belongs to one feed; with a list, the first feed that has it
	// answers, in the order the caller named them.
	const route = found.find((candidate) => candidate !== undefined);

	if (!route) {
		return c.json(
			{
				error: {
					code: "ROUTE_NOT_FOUND",
					message: `No route found with id '${id}'`,
				},
			},
			404
		);
	}

	return c.json({ data: route });
});
