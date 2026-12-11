import type { AgencyTableMap } from "@/constants";
import type { TableMap } from "@/types/static";
import type { DuckDBDataChunk } from "@duckdb/node-api";
import { getStaticFeedUrl } from "@/constants";
import { getDb } from "@/db";

let queryTail = Promise.resolve();

/**
 * Raw SQL against the in-memory DuckDB instance. Values interpolate via `?`
 * placeholders; never splice user input into `sql`.
 *
 * Queries are serialized onto `queryTail`: the process shares one DuckDB
 * connection with a bounded 64 MB memory limit, so running queries in turn
 * prevents concurrent requests from multiplying peak native memory on 512 MB
 * hosts (e.g. Render free tier).
 *
 * Results are read through the bundled result reader rather than converted
 * chunk by chunk: hand-rolled `stream()` + `fetchChunk()` loops measured
 * worse here (per-chunk native churn outlived its usefulness at these row
 * counts), and the reader is the shape the library is tested around.
 */
export async function runQuery<T>(
	sql: string,
	...parameters: string[]
): Promise<T[]> {
	const run = async (): Promise<T[]> => {
		const startedAt = performance.now();
		const db = await getDb();
		const reader = await db.runAndReadAll(sql, parameters);
		await reader.readAll();
		const rows = reader.getRowObjectsJS() as unknown;
		// DuckDB's row type carries nothing the compiler can check against; `T`
		// is the caller's claim about the SELECT.
		// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
		const result = rows as T[];
		if (process.env.TRACKS_DEBUG_TIME === "1") {
			console.info(
				`[query] ${Math.round(performance.now() - startedAt)}ms ${result.length}r ${sql.split("\n").join(" ").slice(0, 150)}`
			);
		}

		return result;
	};

	const task = queryTail.then(run, run);
	queryTail = task.then(
		() => undefined,
		() => undefined
	);

	return task;
}

/**
 * Stream a query one DuckDB chunk at a time, on the same serialized
 * connection as `runQuery`. The journey index build reads a whole timeline
 * this way: column values only, never a row object per row, so a full feed
 * lands in typed arrays instead of a multi-gigabyte object graph.
 */
export async function runStream(
	sql: string,
	parameters: string[],
	visit: (chunk: DuckDBDataChunk) => void
): Promise<void> {
	const run = async (): Promise<void> => {
		const db = await getDb();
		const result = await db.stream(sql, parameters);
		for await (const chunk of result) visit(chunk);
	};

	const task = queryTail.then(run, run);
	queryTail = task.then(
		() => undefined,
		() => undefined
	);

	await task;
}

export async function queryTable<
	TAgency extends keyof AgencyTableMap,
	TTable extends AgencyTableMap[TAgency],
>(
	agency: TAgency,
	table: TTable,
	where?: string,
	...parameters: string[]
): Promise<Array<TableMap[TTable]>> {
	const url = getStaticFeedUrl(agency, table);
	const sql = `SELECT * FROM read_parquet('${url}')${where ? ` WHERE ${where}` : ""}`;
	return runQuery<TableMap[TTable]>(sql, ...parameters);
}
