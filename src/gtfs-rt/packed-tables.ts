import { Polyline } from "../utils/geometry.js";
import { NO_TIME, timeOf } from "./gtfs-files.js";
import { courseKey, type Lookup, type StaticGtfs, type TripMeta, type TripStop } from "./use-static-gtfs.js";

/**
 * Les courses et ce qui se rapporte à chacune, en colonnes : une course est un rang, celui de
 * `trips.txt`. Le GTFS en compte près de cent quarante mille ; autant d'entrées dans une `Map` par
 * table — et autant de copies de leurs identifiants, que la sérialisation d'un processus à l'autre ne
 * partage pas — pesaient plus de 150 Mo.
 */
export type PackedTrips = {
	tripIds: string[];
	/** Les chaînes des descriptions ({@link metas}), chacune une fois. */
	texts: string[];
	/** Les descriptions distinctes, {@link META_WIDTH} colonnes chacune (cf. `packTrips`). */
	metas: Int32Array;
	/** Course → rang de sa description. */
	metaIndexes: Int32Array;
	/** Course → départ et arrivée, à lire par `timeOf`. */
	departures: Int32Array;
	arrivals: Int32Array;
	/** Course → rang de son parcours, ou -1 pour une course sans horaire. */
	layoutIndexes: Int32Array;
	/** Les heures aux arrêts de la course `i` vont de `stopOffsets[i]` à `stopOffsets[i + 1]`. */
	stopOffsets: Int32Array;
	/** À lire par `timeOf`. */
	stopArrivals: Int32Array;
	serviceIds: string[];
	/** Les courses du service `i` vont de `serviceOffsets[i]` à `serviceOffsets[i + 1]`. */
	serviceOffsets: Int32Array;
	serviceTrips: Int32Array;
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
	distances: Float64Array;
	/** Parcours → son tracé emprunté (cf. `RoutePattern`). */
	patternIds: string[];
};

/** Les tracés, bout à bout. */
export type PackedShapes = {
	shapeIds: string[];
	offsets: Int32Array;
	latitudes: Float64Array;
	longitudes: Float64Array;
	distances: Float64Array;
};

export type PackedTables = { trips: PackedTrips; layouts: PackedLayouts; shapes: PackedShapes };

/** Un parcours en cours de lecture (cf. {@link PackedLayouts}). */
export type StopLayout = {
	stopIds: readonly string[];
	stopSequences: readonly number[];
	distances: readonly number[];
	patternId: string;
};

/** Ligne, sens, destination, tracé et service. */
const META_WIDTH = 5;

/** Range chaque chaîne une seule fois, et rend son rang. */
function interner() {
	const texts: string[] = [];
	const ranks = new Map<string, number>();
	const rankOf = (text: string): number => {
		let rank = ranks.get(text);
		if (rank === undefined) {
			rank = texts.push(text) - 1;
			ranks.set(text, rank);
		}
		return rank;
	};
	return { texts, rankOf };
}

/** Les horaires tels que `load-static-gtfs.ts` les lit, courses dans l'ordre de `stop_times.txt`. */
export type LoadedSchedules = {
	tripIds: readonly string[];
	/** Course → rang de son parcours. */
	layoutIndexes: readonly number[];
	/** Les heures de la course `i` vont de `starts[i]` à `starts[i + 1]`. */
	starts: Uint32Array;
	stopArrivals: Int32Array;
	departures: Int32Array;
	arrivals: Int32Array;
};

/** Range les courses en colonnes, dans l'ordre de `trips.txt`. */
export function packTrips(
	trips: ReadonlyMap<string, TripMeta>,
	serviceTrips: ReadonlyMap<string, readonly string[]>,
	schedules: LoadedSchedules,
): PackedTrips {
	const tripIds = [...trips.keys()];
	const ranks = new Map(tripIds.map((tripId, rank) => [tripId, rank]));

	const { texts, rankOf } = interner();
	const metas: number[] = [];
	const metaRanks = new Map<string, number>();
	const metaIndexes = Int32Array.from(trips.values(), (meta) => {
		const columns = [
			rankOf(meta.routeId),
			meta.directionId,
			rankOf(meta.headsign),
			rankOf(meta.shapeId),
			rankOf(meta.serviceId),
		];
		const key = columns.join();
		let rank = metaRanks.get(key);
		if (rank === undefined) {
			rank = metaRanks.size;
			metaRanks.set(key, rank);
			metas.push(...columns);
		}
		return rank;
	});

	const departures = new Int32Array(tripIds.length).fill(NO_TIME);
	const arrivals = new Int32Array(tripIds.length).fill(NO_TIME);
	const layoutIndexes = new Int32Array(tripIds.length).fill(-1);
	/** Course → son rang dans `stop_times.txt`, ou -1. */
	const sources = new Int32Array(tripIds.length).fill(-1);
	for (const [source, tripId] of schedules.tripIds.entries()) {
		const rank = ranks.get(tripId) as number;
		sources[rank] = source;
		departures[rank] = schedules.departures[source] as number;
		arrivals[rank] = schedules.arrivals[source] as number;
		layoutIndexes[rank] = schedules.layoutIndexes[source] as number;
	}

	const stopOffsets = new Int32Array(tripIds.length + 1);
	const stopArrivals = new Int32Array(schedules.stopArrivals.length);
	let row = 0;
	for (const [rank, source] of sources.entries()) {
		stopOffsets[rank] = row;
		if (source === -1) continue;
		const times = schedules.stopArrivals.subarray(schedules.starts[source], schedules.starts[source + 1]);
		stopArrivals.set(times, row);
		row += times.length;
	}
	stopOffsets[tripIds.length] = row;

	const serviceOffsets = new Int32Array(serviceTrips.size + 1);
	const serviceRanks: number[] = [];
	for (const [service, list] of [...serviceTrips.values()].entries()) {
		serviceOffsets[service] = serviceRanks.length;
		for (const tripId of list) serviceRanks.push(ranks.get(tripId) as number);
	}
	serviceOffsets[serviceTrips.size] = serviceRanks.length;

	return {
		tripIds,
		texts,
		metas: Int32Array.from(metas),
		metaIndexes,
		departures,
		arrivals,
		layoutIndexes,
		stopOffsets,
		stopArrivals,
		serviceIds: [...serviceTrips.keys()],
		serviceOffsets,
		serviceTrips: Int32Array.from(serviceRanks),
	};
}

export function packLayouts(layouts: readonly StopLayout[]): PackedLayouts {
	const total = layouts.reduce((sum, layout) => sum + layout.stopIds.length, 0);
	const offsets = new Int32Array(layouts.length + 1);
	const stopIndexes = new Int32Array(total);
	const stopSequences = new Int32Array(total);
	const distances = new Float64Array(total);
	const { texts: stopIds, rankOf } = interner();

	let row = 0;
	for (const [rank, layout] of layouts.entries()) {
		offsets[rank] = row;
		stopIndexes.set(layout.stopIds.map(rankOf), row);
		stopSequences.set(layout.stopSequences, row);
		distances.set(layout.distances, row);
		row += layout.stopIds.length;
	}
	offsets[layouts.length] = row;

	return {
		offsets,
		stopIds,
		stopIndexes,
		stopSequences,
		distances,
		patternIds: layouts.map((layout) => layout.patternId),
	};
}

export function packShapes(shapes: ReadonlyMap<string, Polyline>): PackedShapes {
	let total = 0;
	for (const shape of shapes.values()) total += shape.length;

	const offsets = new Int32Array(shapes.size + 1);
	const latitudes = new Float64Array(total);
	const longitudes = new Float64Array(total);
	const distances = new Float64Array(total);

	let row = 0;
	for (const [rank, shape] of [...shapes.values()].entries()) {
		offsets[rank] = row;
		latitudes.set(shape.latitudes, row);
		longitudes.set(shape.longitudes, row);
		distances.set(shape.distances, row);
		row += shape.length;
	}
	offsets[shapes.size] = row;

	return { shapeIds: [...shapes.keys()], offsets, latitudes, longitudes, distances };
}

/** Ce que {@link unpackTables} reconstitue du GTFS. */
export type UnpackedGtfs = Pick<
	StaticGtfs,
	| "trips"
	| "tripPatterns"
	| "tripStopSequences"
	| "tripDepartures"
	| "tripArrivals"
	| "tripCourseKeys"
	| "courseVersions"
	| "serviceTrips"
	| "shapes"
>;

/**
 * Les tables reçues du processus de chargement, telles que le reste les consulte. Leurs colonnes sont
 * recopiées au passage : désérialisées, elles ne sont que des vues sur le message tout entier,
 * qu'elles retiendraient en mémoire tant qu'elles servent.
 */
export function unpackTables({ trips, layouts, shapes }: PackedTables): UnpackedGtfs {
	const { tripIds } = trips;
	const ranks = new Map(tripIds.map((tripId, rank) => [tripId, rank]));
	const metas = unpackMetas(trips);
	const metaIndexes = trips.metaIndexes.slice();
	const departures = trips.departures.slice();
	const arrivals = trips.arrivals.slice();
	const stopLayouts = unpackLayouts(layouts);
	const layoutIndexes = trips.layoutIndexes.slice();

	// Ces lectures durent autant que les tables, et retiennent tout ce qu'une fonction écrite ici cite :
	// aucune ne doit citer `trips` ni `layouts`, ce serait garder le message.
	const metaAt = (rank: number) => metas[metaIndexes[rank] as number] as TripMeta;
	const layoutAt = (rank: number) => stopLayouts[layoutIndexes[rank] as number];
	const timeAt = (times: Int32Array) => (rank: number) => {
		const time = times[rank] as number;
		return time === NO_TIME ? undefined : time;
	};
	const departureAt = timeAt(departures);
	const tripCourseKeys = new TripTable(tripIds, ranks, (rank) => {
		const origin = layoutAt(rank)?.stopIds[0];
		const departure = departureAt(rank);
		// Course sans horaire : elle n'a pas de quoi être rapprochée de quoi que ce soit.
		if (origin === undefined || departure === undefined) return undefined;
		const { routeId, directionId } = metaAt(rank);
		return courseKey(routeId, directionId, origin, departure);
	});

	return {
		trips: new TripTable(tripIds, ranks, metaAt),
		tripPatterns: new TripTable(tripIds, ranks, (rank) => layoutAt(rank)?.patternId),
		tripStopSequences: new TripSchedules(ranks, layoutAt, trips.stopOffsets.slice(), trips.stopArrivals.slice()),
		tripDepartures: new TripTable(tripIds, ranks, departureAt),
		tripArrivals: new TripTable(tripIds, ranks, timeAt(arrivals)),
		tripCourseKeys,
		courseVersions: new CourseVersions(tripCourseKeys),
		serviceTrips: unpackServiceTrips(trips),
		shapes: unpackShapes(shapes),
	};
}

function unpackMetas({ texts, metas }: PackedTrips): TripMeta[] {
	const textAt = (column: number) => texts[metas[column] as number] as string;
	return Array.from({ length: metas.length / META_WIDTH }, (_, rank) => {
		const column = rank * META_WIDTH;
		return {
			routeId: textAt(column),
			directionId: metas[column + 1] as number,
			headsign: textAt(column + 2),
			shapeId: textAt(column + 3),
			serviceId: textAt(column + 4),
		};
	});
}

function unpackLayouts(layouts: PackedLayouts): StopLayout[] {
	return layouts.patternIds.map((patternId, rank) => {
		const from = layouts.offsets[rank];
		const to = layouts.offsets[rank + 1];
		return {
			stopIds: Array.from(layouts.stopIndexes.subarray(from, to), (index) => layouts.stopIds[index] as string),
			stopSequences: Array.from(layouts.stopSequences.subarray(from, to)),
			distances: Array.from(layouts.distances.subarray(from, to)),
			patternId,
		};
	});
}

function unpackServiceTrips({ tripIds, serviceIds, serviceOffsets, serviceTrips }: PackedTrips): Map<string, string[]> {
	return new Map(
		serviceIds.map((serviceId, rank) => [
			serviceId,
			Array.from(
				serviceTrips.subarray(serviceOffsets[rank], serviceOffsets[rank + 1]),
				(trip) => tripIds[trip] as string,
			),
		]),
	);
}

function unpackShapes(shapes: PackedShapes): Map<string, Polyline> {
	const latitudes = shapes.latitudes.slice();
	const longitudes = shapes.longitudes.slice();
	const distances = shapes.distances.slice();
	return new Map(
		shapes.shapeIds.map((shapeId, rank) => {
			const from = shapes.offsets[rank];
			const to = shapes.offsets[rank + 1];
			return [
				shapeId,
				new Polyline(latitudes.subarray(from, to), longitudes.subarray(from, to), distances.subarray(from, to)),
			];
		}),
	);
}

/**
 * Ce que le GTFS dit de chaque course, lu dans ses colonnes et consulté comme une `Map` : toutes les
 * tables partagent le même index des identifiants.
 */
class TripTable<V> implements Lookup<string, V> {
	readonly #tripIds: readonly string[];
	readonly #ranks: ReadonlyMap<string, number>;
	readonly #read: (rank: number) => V | undefined;
	#size: number | undefined;

	constructor(tripIds: readonly string[], ranks: ReadonlyMap<string, number>, read: (rank: number) => V | undefined) {
		this.#tripIds = tripIds;
		this.#ranks = ranks;
		this.#read = read;
	}

	get size(): number {
		if (this.#size === undefined) {
			this.#size = 0;
			for (let rank = 0; rank < this.#tripIds.length; rank += 1) if (this.#read(rank) !== undefined) this.#size += 1;
		}
		return this.#size;
	}

	has(tripId: string): boolean {
		return this.get(tripId) !== undefined;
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

/**
 * Les versions de chaque course (cf. `StaticGtfs.courseVersions`). L'index se bâtit à la première
 * demande : seule la saisie d'annulations s'en sert.
 */
class CourseVersions implements Lookup<string, string[]> {
	readonly #tripCourseKeys: Lookup<string, string>;
	#versions: Map<string, string[]> | undefined;

	constructor(tripCourseKeys: Lookup<string, string>) {
		this.#tripCourseKeys = tripCourseKeys;
	}

	get size(): number {
		return this.#index().size;
	}

	has(key: string): boolean {
		return this.#index().has(key);
	}

	get(key: string): string[] | undefined {
		return this.#index().get(key);
	}

	[Symbol.iterator](): Iterator<[string, string[]]> {
		return this.#index()[Symbol.iterator]();
	}

	#index(): Map<string, string[]> {
		if (this.#versions === undefined) {
			this.#versions = new Map();
			for (const [tripId, key] of this.#tripCourseKeys) {
				const versions = this.#versions.get(key);
				if (versions === undefined) this.#versions.set(key, [tripId]);
				else versions.push(tripId);
			}
		}
		return this.#versions;
	}
}

/**
 * L'horaire théorique de chaque course : son parcours, partagé, et ses heures. La liste d'arrêts d'une
 * course se reconstitue à chaque lecture. Il n'y a rien à mettre en cache — une lecture coûte quelques
 * dizaines d'objets, et les courses lues d'un relevé à l'autre sont des milliers —, mais qui ne veut
 * que ses quais ou l'heure d'un arrêt s'en passe (cf. {@link stopIds}, {@link arrivalAt}).
 */
export class TripSchedules {
	readonly #ranks: ReadonlyMap<string, number>;
	readonly #layoutAt: (rank: number) => StopLayout | undefined;
	readonly #offsets: Int32Array;
	readonly #arrivals: Int32Array;

	constructor(
		ranks: ReadonlyMap<string, number> = new Map(),
		layoutAt: (rank: number) => StopLayout | undefined = () => undefined,
		offsets: Int32Array = new Int32Array(1),
		arrivals: Int32Array = new Int32Array(0),
	) {
		this.#ranks = ranks;
		this.#layoutAt = layoutAt;
		this.#offsets = offsets;
		this.#arrivals = arrivals;
	}

	/** Les arrêts de la course, dans l'ordre. */
	get(tripId: string): TripStop[] | undefined {
		const rank = this.#ranks.get(tripId);
		const layout = rank === undefined ? undefined : this.#layoutAt(rank);
		if (rank === undefined || layout === undefined) return undefined;

		const start = this.#offsets[rank] as number;
		return layout.stopIds.map((stopId, index) => ({
			stopSequence: layout.stopSequences[index] as number,
			stopId,
			distance: layout.distances[index] as number,
			arrival: timeOf(this.#arrivals[start + index]),
		}));
	}

	/** Les quais de la course, dans l'ordre, sans reconstituer son horaire. */
	stopIds(tripId: string): readonly string[] | undefined {
		const rank = this.#ranks.get(tripId);
		return rank === undefined ? undefined : this.#layoutAt(rank)?.stopIds;
	}

	/** L'arrivée à l'arrêt de ce rang dans la liste, sans reconstituer l'horaire ; `NaN` si on l'ignore. */
	arrivalAt(tripId: string, index: number): number {
		const rank = this.#ranks.get(tripId);
		return rank === undefined ? Number.NaN : timeOf(this.#arrivals[(this.#offsets[rank] as number) + index]);
	}
}
