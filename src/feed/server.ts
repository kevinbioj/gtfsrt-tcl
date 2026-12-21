import { type Context, Hono } from "hono";
import { rateLimiter } from "hono-rate-limiter";

import { FEED_NAMES, type Feed, type Feeds } from "./feeds.js";

/** Sert les derniers feeds, chacun en Protocol Buffers et en JSON. */
export function createServer(feeds: () => Feeds): Hono {
	const hono = new Hono();
	hono.use(
		rateLimiter({
			windowMs: 5_000,
			limit: 5,
			keyGenerator: (c) => `${c.req.header("CF-Connecting-IP")}_${c.req.method}_${c.req.path}`,
			handler: (c) => c.json({ code: 429, message: "Too many requests, please try again later." }, 429),
		}),
	);

	hono.get("/", (c) => respond(c, feeds().all, c.req.query("format") === "json" ? "json" : "protobuf"));
	for (const name of FEED_NAMES) {
		hono.get(`/${name}`, (c) => respond(c, feeds()[name], "protobuf"));
		hono.get(`/${name}.json`, (c) => respond(c, feeds()[name], "json"));
	}
	return hono;
}

function respond(c: Context, feed: Feed, format: "protobuf" | "json") {
	const publishedAt = feed.timestamp * 1000;
	c.header("Last-Modified", new Date(publishedAt).toUTCString());
	if (publishedAt <= Date.parse(c.req.header("If-Modified-Since") ?? "")) return c.body(null, 304);

	if (format === "json") return c.json(feed.json);
	return c.body(feed.protobuf, 200, { "Content-Type": "application/octet-stream" });
}
