import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

import type { Gtfs } from "../gtfs/gtfs.js";

/** Ce que transmet le processus de chargement (cf. `gtfs-loader.ts`). */
export type LoadedGtfs = { gtfs: Gtfs; signature: string | null };

/**
 * Le GTFS statique de TCL : c'est dans ses courses et ses arrêts que se traduit le temps réel de Pysae,
 * et dans ses lignes que se retrouvent celles que citent les infos trafic. Les courses et les véhicules
 * de SIRI Lite s'y rapportent déjà.
 *
 * `current` vaut `undefined` tant qu'aucun chargement n'a réussi.
 */
export function createTclGtfs(url: string) {
	let loaded: (LoadedGtfs & { lines: string }) | undefined;

	return {
		get current(): Gtfs | undefined {
			return loaded?.gtfs;
		},

		/**
		 * Recharge le GTFS si sa version publiée a changé, ou si `lineNames` — les noms des lignes dont il
		 * faut les courses — n'est plus la même liste.
		 */
		async refresh(lineNames: readonly string[]): Promise<void> {
			const lines = lineNames.toSorted().join();
			if (loaded?.lines === lines) {
				const published = await fetchSignature(url);
				if (published === null || published === loaded.signature) return;
			}
			loaded = { ...(await loadInOwnProcess(url, lineNames)), lines };
			console.log(`✓ TCL GTFS: loaded ${loaded.gtfs.routes.size} routes and ${loaded.gtfs.trips.size} trips.`);
		},
	};
}

/**
 * Un processus, et non un worker : lire près de trois millions d'horaires tient la boucle d'événements
 * plusieurs secondes et coûte des centaines de mégaoctets, que l'allocateur garde pour le processus même
 * quand un worker les lui a rendus. Un processus qui se termine, lui, rend tout au système.
 */
function loadInOwnProcess(url: string, lineNames: readonly string[]): Promise<LoadedGtfs> {
	return new Promise((resolve, reject) => {
		const loaderPath = fileURLToPath(import.meta.resolve("./gtfs-loader.js"));
		const child = fork(loaderPath, [url, ...lineNames], { serialization: "advanced" });
		child.once("message", (message) => resolve(message as LoadedGtfs));
		child.once("error", reject);
		child.once("exit", (code, signal) => reject(new Error(`TCL GTFS loader exited (code ${code}, signal ${signal}).`)));
	});
}

async function fetchSignature(url: string): Promise<string | null> {
	const response = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(20_000) });
	if (!response.ok) throw new Error(`Unable to check the TCL GTFS version (HTTP ${response.status}).`);
	return signatureOf(response);
}

/** La version publiée du GTFS, `null` si aucun en-tête ne la dit. */
export function signatureOf({ headers }: Response): string | null {
	return headers.get("etag") ?? headers.get("last-modified");
}
