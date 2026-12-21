import { serve } from "@hono/node-server";

import { PORT, STATIC_GTFS_URL } from "./config.js";
import { buildFeeds } from "./feed/feeds.js";
import { dropExpired, emptyRealtime, overlay, valuesOf } from "./feed/realtime.js";
import { createServer } from "./feed/server.js";
import { createPysaeRealtime } from "./pysae/realtime.js";
import { createServiceAlerts } from "./siri-lite/service-alerts.js";
import { watchSiriRealtime } from "./siri-lite/watch-realtime.js";
import { createTclGtfs } from "./tcl/tcl-gtfs.js";
import { repeatEvery } from "./utils/repeat-every.js";

const GTFS_INTERVAL = Temporal.Duration.from({ minutes: 5 }).total("milliseconds");
const PYSAE_INTERVAL = Temporal.Duration.from({ seconds: 10 }).total("milliseconds");
const SERVICE_ALERTS_INTERVAL = Temporal.Duration.from({ minutes: 1 }).total("milliseconds");

console.log(` ,----.,--------.,------.,---.        ,------.,--------. ,--------.,-----.,--.
'  .-./'--.  .--'|  .---'   .-',-----.|  .--. '--.  .--' '--.  .--'  .--./|  |
|  | .---.|  |   |  \`--,\`.  \`-.'-----'|  '--'.'  |  |       |  |  |  |    |  |
'  '--'  ||  |   |  |\`  .-'    |      |  |\\  \\   |  |       |  |  '  '--'\\|  '--.
 \`------' \`--'   \`--'   \`-----'       \`--' '--'  \`--'       \`--'   \`-----'\`-----'`);

let siri = emptyRealtime();
const pysae = createPysaeRealtime();
const serviceAlerts = createServiceAlerts();
const tclGtfs = createTclGtfs(STATIC_GTFS_URL);

let feeds = buildFeeds(valuesOf(siri), []);

function publish() {
	try {
		dropExpired(siri);
		// Pysae l'emporte : des lignes qu'il suit, SIRI Lite n'a que l'horaire théorique.
		feeds = buildFeeds(overlay(valuesOf(siri), pysae.snapshot()), serviceAlerts.entities);
	} catch (cause) {
		console.error("✘ Failed to publish feeds:", cause);
	}
}

watchSiriRealtime((realtime) => {
	siri = realtime;
	publish();
});

await repeatEvery(GTFS_INTERVAL, "static GTFS", async () => {
	await pysae.refreshGtfs();
	await tclGtfs.refresh(pysae.tclLineNames());
});

void repeatEvery(SERVICE_ALERTS_INTERVAL, "service alerts", async () => {
	if (tclGtfs.current === undefined) return;
	await serviceAlerts.refresh(tclGtfs.current);
	publish();
});

await repeatEvery(PYSAE_INTERVAL, "Pysae realtime", async () => {
	if (tclGtfs.current !== undefined) await pysae.refresh(tclGtfs.current);
	publish();
});

serve({ fetch: createServer(() => feeds).fetch, port: PORT });
console.log(`|> Listening on :${PORT}`);
