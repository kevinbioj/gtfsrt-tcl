import { NO_TIME, type StopTimes, timeOf } from "./gtfs-files.js";
import type { Lookup, StaticGtfs, TripMeta, TripStop } from "./use-static-gtfs.js";

/**
 * Les courses et ce qui se rapporte à chacune, en colonnes : une course est un rang, celui de
 * `trips.txt`. Le GTFS en compte près de cent quarante mille ; autant d'entrées dans une `Map` par
 * table — et autant de copies de leurs identifiants, que la sérialisation d'un processus à l'autre ne
 * partage pas — pèseraient bien plus lourd.
 */
export type PackedTrips = {
	tripIds: string[];
	/** Les descriptions distinctes, chacune une fois. */
	metas: TripMeta[];
	/** Course → rang de sa description. */
	metaIndexes: Int32Array;
	/** Course → arrivée au terminus, à lire par `timeOf`. */
	arrivals: Int32Array;
	/** Course → rang de son parcours, ou -1 pour une course sans horaire. */
	layoutIndexes: Int32Array;
	/** Les heures aux arrêts de la course `i` vont de `stopOffsets[i]` à `stopOffsets[i + 1]`. */
	stopOffsets: Int32Array;
	/** À lire par `timeOf`. */
	stopArrivals: Int32Array;
};

/**
 * Les parcours : tout ce que l'horaire d'une course partage avec celles qui font le même trajet, donc
 * tout sauf les heures. Les cent quarante mille courses n'en suivent que quelques milliers.
 */
export type PackedLayouts = {
	/** Les arrêts du parcours `i` vont de `offsets[i]` à `offsets[i + 1]`. */
	offsets: Int32Array;
	stopIds: string[];
	/** Rang de l'arrêt dans {@link stopIds}. */
	stopIndexes: Int32Array;
	stopSequences: Int32Array;
};

export type PackedTables = { trips: PackedTrips; layouts: PackedLayouts };

/** Un parcours (cf. {@link PackedLayouts}). */
export type StopLayout = { stopIds: readonly string[]; stopSequences: readonly number[] };

/** Range les courses en colonnes, dans l'ordre de `trips.txt`. */
export function packTrips(
	trips: ReadonlyMap<string, TripMeta>,
	times: StopTimes,
	/** Course, dans l'ordre de `stop_times.txt` → rang de son parcours. */
	timesLayouts: readonly number[],
): PackedTrips {
	const tripIds = [...trips.keys()];
	const ranks = new Map(tripIds.map((tripId, rank) => [tripId, rank]));

	const metas: TripMeta[] = [];
	const metaRanks = new Map<string, number>();
	const metaIndexes = Int32Array.from(trips.values(), (meta) => {
		const key = JSON.stringify([meta.routeId, meta.directionId, meta.serviceId]);
		let rank = metaRanks.get(key);
		if (rank === undefined) {
			rank = metas.push(meta) - 1;
			metaRanks.set(key, rank);
		}
		return rank;
	});

	const arrivals = new Int32Array(tripIds.length).fill(NO_TIME);
	const layoutIndexes = new Int32Array(tripIds.length).fill(-1);
	/** Course → son rang dans `stop_times.txt`, ou -1. */
	const sources = new Int32Array(tripIds.length).fill(-1);
	for (const [source, tripId] of times.tripIds.entries()) {
		const rank = ranks.get(tripId) as number;
		sources[rank] = source;
		arrivals[rank] = times.tripArrivals[source] as number;
		layoutIndexes[rank] = timesLayouts[source] as number;
	}

	const stopOffsets = new Int32Array(tripIds.length + 1);
	const stopArrivals = new Int32Array(times.arrivals.length);
	let row = 0;
	for (const [rank, source] of sources.entries()) {
		stopOffsets[rank] = row;
		if (source === -1) continue;
		const tripTimes = times.arrivals.subarray(times.starts[source], times.starts[source + 1]);
		stopArrivals.set(tripTimes, row);
		row += tripTimes.length;
	}
	stopOffsets[tripIds.length] = row;

	return { tripIds, metas, metaIndexes, arrivals, layoutIndexes, stopOffsets, stopArrivals };
}

export function packLayouts(layouts: readonly StopLayout[]): PackedLayouts {
	const total = layouts.reduce((sum, layout) => sum + layout.stopIds.length, 0);
	const offsets = new Int32Array(layouts.length + 1);
	const stopIndexes = new Int32Array(total);
	const stopSequences = new Int32Array(total);
	const stopIds: string[] = [];
	const stopRanks = new Map<string, number>();

	let row = 0;
	for (const [rank, layout] of layouts.entries()) {
		offsets[rank] = row;
		stopSequences.set(layout.stopSequences, row);
		for (const stopId of layout.stopIds) {
			let stop = stopRanks.get(stopId);
			if (stop === undefined) {
				stop = stopIds.push(stopId) - 1;
				stopRanks.set(stopId, stop);
			}
			stopIndexes[row] = stop;
			row += 1;
		}
	}
	offsets[layouts.length] = row;

	return { offsets, stopIds, stopIndexes, stopSequences };
}

/** Ce que {@link unpackTables} reconstitue du GTFS. */
export type UnpackedGtfs = Pick<StaticGtfs, "trips" | "tripStopSequences" | "tripArrivals">;

/**
 * Les tables reçues du processus de chargement, telles que le reste les consulte. Leurs colonnes sont
 * recopiées au passage : désérialisées, elles ne sont que des vues sur le message tout entier,
 * qu'elles retiendraient en mémoire tant qu'elles servent.
 */
export function unpackTables({ trips, layouts }: PackedTables): UnpackedGtfs {
	const { tripIds, metas } = trips;
	const ranks = new Map(tripIds.map((tripId, rank) => [tripId, rank]));
	const metaIndexes = trips.metaIndexes.slice();
	const arrivals = trips.arrivals.slice();
	const stopLayouts = unpackLayouts(layouts);
	const layoutIndexes = trips.layoutIndexes.slice();
	const stopOffsets = trips.stopOffsets.slice();
	const stopArrivals = trips.stopArrivals.slice();

	// Ces lectures durent autant que les tables, et retiennent tout ce qu'une fonction écrite ici cite :
	// aucune ne doit citer `trips` ni `layouts`, ce serait garder le message.
	return {
		trips: new TripTable(tripIds, ranks, (rank) => metas[metaIndexes[rank] as number]),
		tripArrivals: new TripTable(tripIds, ranks, (rank) => {
			const time = arrivals[rank] as number;
			return time === NO_TIME ? undefined : time;
		}),
		// La liste d'arrêts d'une course se reconstitue à chaque lecture : elle ne coûte que quelques
		// dizaines d'objets, que garder pour toutes les courses en ferait des millions.
		tripStopSequences: new TripTable(tripIds, ranks, (rank): TripStop[] | undefined => {
			const layout = stopLayouts[layoutIndexes[rank] as number];
			const start = stopOffsets[rank] as number;
			return layout?.stopIds.map((stopId, index) => ({
				stopSequence: layout.stopSequences[index] as number,
				stopId,
				arrival: timeOf(stopArrivals[start + index]),
			}));
		}),
	};
}

function unpackLayouts({ offsets, stopIds, stopIndexes, stopSequences }: PackedLayouts): StopLayout[] {
	return Array.from({ length: offsets.length - 1 }, (_, rank) => {
		const from = offsets[rank];
		const to = offsets[rank + 1];
		return {
			stopIds: Array.from(stopIndexes.subarray(from, to), (index) => stopIds[index] as string),
			stopSequences: Array.from(stopSequences.subarray(from, to)),
		};
	});
}

/**
 * Ce que le GTFS dit de chaque course, lu dans ses colonnes et consulté comme une `Map` : toutes les
 * tables partagent le même index des identifiants.
 */
class TripTable<V> implements Lookup<string, V> {
	readonly #tripIds: readonly string[];
	readonly #ranks: ReadonlyMap<string, number>;
	readonly #read: (rank: number) => V | undefined;

	constructor(tripIds: readonly string[], ranks: ReadonlyMap<string, number>, read: (rank: number) => V | undefined) {
		this.#tripIds = tripIds;
		this.#ranks = ranks;
		this.#read = read;
	}

	/** Nombre de courses du GTFS, qu'elles aient ou non une valeur dans cette table. */
	get size(): number {
		return this.#tripIds.length;
	}

	get(tripId: string): V | undefined {
		const rank = this.#ranks.get(tripId);
		return rank === undefined ? undefined : this.#read(rank);
	}

	*[Symbol.iterator](): Generator<[string, V]> {
		for (const [rank, tripId] of this.#tripIds.entries()) {
			const value = this.#read(rank);
			if (value !== undefined) yield [tripId, value];
		}
	}
}
