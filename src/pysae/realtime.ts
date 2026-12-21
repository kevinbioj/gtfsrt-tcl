import GtfsRealtime from "gtfs-realtime-bindings";

import {
	dropExpired,
	type ExpiringRealtime,
	emptyRealtime,
	keepLatest,
	type Realtime,
	valuesOf,
} from "../feed/realtime.js";
import { type Gtfs, parseGtfs } from "../gtfs/gtfs.js";
import { PYSAE_GROUPS, type PysaeGroup, tclLineNames } from "./groups.js";
import { translate } from "./translate.js";
import { createTripResolver, type TripResolver } from "./trip-resolver.js";

type FeedMessage = GtfsRealtime.transit_realtime.IFeedMessage;
const { FeedMessage } = GtfsRealtime.transit_realtime;

const API_URL = "https://pysae.com/api/v2/groups";
const FETCH_TIMEOUT = 20_000;

type GroupState = {
	group: PysaeGroup;
	/** Le GTFS auquel se rapporte le temps réel du groupe, et de quoi savoir s'il a changé. */
	gtfs: Gtfs | undefined;
	etag: string | null;
	resolver: TripResolver | undefined;
	realtime: ExpiringRealtime;
};

/**
 * Le temps réel des lignes que suit Pysae (cf. `PYSAE_GROUPS`), traduit dans les identifiants de TCL
 * pour se fondre dans le reste du feed. Un groupe dont le relevé échoue garde le précédent, qui expire
 * comme le reste.
 */
export function createPysaeRealtime() {
	const states = PYSAE_GROUPS.map(
		(group): GroupState => ({
			group,
			gtfs: undefined,
			etag: null,
			resolver: undefined,
			realtime: emptyRealtime(),
		}),
	);

	async function forEachGroup(subject: string, task: (state: GroupState) => Promise<void>) {
		await Promise.all(
			states.map((state) =>
				task(state).catch((cause) =>
					console.error(`✘ Unable to update Pysae ${state.group.name} ${subject}, keeping the previous one.`, cause),
				),
			),
		);
	}

	return {
		refreshGtfs: () => forEachGroup("GTFS", refreshGtfs),

		/** Les noms que peuvent porter chez TCL les lignes suivies. */
		tclLineNames: (): string[] =>
			states.flatMap(({ group, gtfs }) =>
				Array.from(gtfs?.routes.values() ?? []).flatMap(({ name }) => tclLineNames(group, name)),
			),

		refresh: (tcl: Gtfs) => forEachGroup("realtime", (state) => refreshRealtime(state, tcl)),

		/** Une course ou un véhicule que deux groupes se disputent revient au plus récent. */
		snapshot(): Realtime {
			const merged = emptyRealtime();
			for (const { realtime } of states) {
				dropExpired(realtime);
				for (const [id, entry] of realtime.tripUpdates) keepLatest(merged.tripUpdates, id, entry);
				for (const [id, entry] of realtime.vehiclePositions) keepLatest(merged.vehiclePositions, id, entry);
			}
			return valuesOf(merged);
		},
	};
}

/** Pysae ne répond pas aux requêtes HEAD, mais honore `If-None-Match`. */
async function refreshGtfs(state: GroupState) {
	const response = await fetchGroup(
		state.group,
		"gtfs/pub",
		state.etag === null ? {} : { "If-None-Match": state.etag },
	);
	if (response.status === 304) return;

	state.gtfs = parseGtfs(new Uint8Array(await response.arrayBuffer()));
	state.etag = response.headers.get("etag");
	console.log(`✓ Pysae ${state.group.name}: loaded ${state.gtfs.trips.size} trips from GTFS.`);
}

async function refreshRealtime(state: GroupState, tcl: Gtfs) {
	const { group, gtfs: pysae } = state;
	if (pysae === undefined) return;

	const response = await fetchGroup(group, "gtfs-rt");
	const message = FeedMessage.decode(new Uint8Array(await response.arrayBuffer()));
	// En objets simples, les entiers 64 bits en nombres : ce qui en sort se publie tel quel.
	const feed = FeedMessage.toObject(message, { longs: Number }) as FeedMessage;

	if (state.resolver?.pair.pysae !== pysae || state.resolver.pair.tcl !== tcl)
		state.resolver = createTripResolver(group, { pysae, tcl });
	state.realtime = translate(feed, state.resolver, group.operator);
	dropExpired(state.realtime);
	console.log(
		`✓ Pysae ${group.name}: ${feed.entity?.length ?? 0} entities received, ${state.realtime.tripUpdates.size} TCL trips and ${state.realtime.vehiclePositions.size} vehicles currently published.`,
	);
}

async function fetchGroup(group: PysaeGroup, resource: string, headers: Record<string, string> = {}) {
	const response = await fetch(`${API_URL}/${group.name}/${resource}`, {
		headers,
		signal: AbortSignal.timeout(FETCH_TIMEOUT),
	});
	if (!response.ok && response.status !== 304) throw new Error(`HTTP ${response.status}`);
	return response;
}
