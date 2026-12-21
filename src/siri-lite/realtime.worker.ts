import { parentPort } from "node:worker_threads";

import { repeatEvery } from "../utils/repeat-every.js";
import { createSiriRealtime } from "./realtime.js";

const REFRESH_INTERVAL = Temporal.Duration.from({ seconds: 20 }).total("milliseconds");

const realtime = createSiriRealtime();

await repeatEvery(REFRESH_INTERVAL, "SIRI Lite realtime", async () => {
	await realtime.refresh();
	parentPort?.postMessage(realtime.entities);
});
