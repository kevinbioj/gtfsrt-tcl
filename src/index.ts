import { Worker } from "node:worker_threads";
import { serve } from "@hono/node-server";
import GtfsRealtime from "gtfs-realtime-bindings";
import { Hono } from "hono";
import { rateLimiter } from "hono-rate-limiter";

import { GTFS_CHECK_INTERVAL, PORT, PYSAE_FEEDS, STATIC_GTFS_URL } from "./config.js";
import { createFeed } from "./gtfs-rt/create-feed.js";
import { handleRequest } from "./gtfs-rt/handle-request.js";
import { useServiceAlerts } from "./gtfs-rt/use-service-alerts.js";
import { useStaticGtfs } from "./gtfs-rt/use-static-gtfs.js";
import { mergeRealtime, usePysaeFeeds } from "./pysae/use-pysae-feeds.js";
import type { FeedData, PublishedFeeds, RealtimeSnapshot } from "./types.js";

console.log(` ,----.,--------.,------.,---.        ,------.,--------. ,--------.,-----.,--.
'  .-./'--.  .--'|  .---'   .-',-----.|  .--. '--.  .--' '--.  .--'  .--./|  |
|  | .---.|  |   |  \`--,\`.  \`-.'-----'|  '--'.'  |  |       |  |  |  |    |  |
'  '--'  ||  |   |  |\`  .-'    |      |  |\\  \\   |  |       |  |  '  '--'\\|  '--.
 \`------' \`--'   \`--'   \`-----'       \`--' '--'  \`--'       \`--'   \`-----'\`-----'`);

const emptyFeed: FeedData = { pb: new Uint8Array(), json: {}, timestamp: 0 };

let feeds: PublishedFeeds = {
	global: emptyFeed,
	tripUpdates: emptyFeed,
	vehiclePositions: emptyFeed,
	serviceAlerts: emptyFeed,
};

/** Le dernier relevé de SIRI Lite, tel que le worker temps réel le transmet. */
let realtime: RealtimeSnapshot = { tripUpdates: new Map(), vehiclePositions: new Map() };

const staticGtfs = await useStaticGtfs(STATIC_GTFS_URL, GTFS_CHECK_INTERVAL);
// Les lignes que Cars Faure exploite en sous-traitance : SIRI Lite n'en a que l'horaire théorique.
const pysae = usePysaeFeeds(PYSAE_FEEDS, staticGtfs, () => publish());
const serviceAlerts = useServiceAlerts(staticGtfs, () => publish());

function encode(feed: GtfsRealtime.transit_realtime.FeedMessage): FeedData {
	return {
		pb: GtfsRealtime.transit_realtime.FeedMessage.encode(feed).finish(),
		json: feed.toJSON(),
		timestamp: Number(feed.header.timestamp),
	};
}

/** Réassemble et encode les feeds : le dernier temps réel de SIRI Lite et de Pysae, et les infos trafic. */
function publish() {
	try {
		const { tripUpdates, vehiclePositions } = mergeRealtime(realtime, pysae.snapshot(Math.floor(Date.now() / 1000)));
		feeds = {
			global: encode(createFeed(tripUpdates, vehiclePositions, serviceAlerts.entities)),
			tripUpdates: encode(createFeed(tripUpdates, null, null)),
			vehiclePositions: encode(createFeed(null, vehiclePositions, null)),
			serviceAlerts: encode(createFeed(null, null, serviceAlerts.entities)),
		};
	} catch (cause) {
		console.error("✘ Failed to publish feeds:", cause);
	}
}

// ---

const hono = new Hono();
hono.use(
	rateLimiter({
		windowMs: 5_000,
		limit: 5,
		keyGenerator: (c) => `${c.req.header("CF-Connecting-IP")}_${c.req.method}_${c.req.path}`,
		handler: (c) => c.json({ code: 429, message: "Too many requests, please try again later." }, 429),
	}),
);
hono.get("/trip-updates", (c) => handleRequest(c, "protobuf", feeds.tripUpdates));
hono.get("/trip-updates.json", (c) => handleRequest(c, "json", feeds.tripUpdates));
hono.get("/vehicle-positions", (c) => handleRequest(c, "protobuf", feeds.vehiclePositions));
hono.get("/vehicle-positions.json", (c) => handleRequest(c, "json", feeds.vehiclePositions));
hono.get("/service-alerts", (c) => handleRequest(c, "protobuf", feeds.serviceAlerts));
hono.get("/service-alerts.json", (c) => handleRequest(c, "json", feeds.serviceAlerts));
hono.get("/", (c) => handleRequest(c, c.req.query("format") === "json" ? "json" : "protobuf", feeds.global));

serve({ fetch: hono.fetch, port: PORT });
console.log(`|> Listening on :${PORT}`);

// ---

// In dev (tsx), import.meta.url ends with .ts. In prod (node), it ends with .js.
const workerPath = new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url);

function startWorker() {
	const worker = new Worker(workerPath);

	worker.on("message", (message: RealtimeSnapshot) => {
		realtime = message;
		publish();
	});

	worker.on("error", (err) => {
		console.error("Worker error:", err);
	});

	worker.on("exit", (code) => {
		if (code !== 0) {
			console.error(`Worker stopped with exit code ${code}. Restarting in 5s...`);
			setTimeout(startWorker, 5000);
		} else {
			console.log("Worker exited normally.");
		}
	});

	return worker;
}

startWorker();
