import { Worker } from "node:worker_threads";

import type { ExpiringRealtime } from "../feed/realtime.js";

const RESTART_DELAY = 5_000;

/**
 * Relève SIRI Lite dans son propre thread — ses réponses pèsent plusieurs mégaoctets, et les lire ici
 * retarderait les requêtes servies. `onUpdate` reçoit l'état complet après chaque relevé réussi.
 */
export function watchSiriRealtime(onUpdate: (realtime: ExpiringRealtime) => void) {
	const worker = new Worker(new URL(import.meta.resolve("./realtime.worker.js")));
	worker.on("message", onUpdate);
	worker.on("error", (cause) => console.error("✘ SIRI Lite worker failed!", cause));
	worker.on("exit", (code) => {
		console.error(`✘ SIRI Lite worker stopped with exit code ${code}. Restarting in ${RESTART_DELAY}ms...`);
		setTimeout(() => watchSiriRealtime(onUpdate), RESTART_DELAY);
	});
}
