import type { Gtfs, Trip, TripStop } from "../gtfs/gtfs.js";
import { haversine } from "../utils/geometry.js";

/**
 * Écart toléré, en secondes, entre l'horaire théorique d'un arrêt selon Pysae et selon TCL pour y voir
 * le même passage. Les deux GTFS ne sont pas de la même version : à une minute ou deux près, c'est le
 * même horaire ; au-delà, c'est une autre course.
 */
const MATCH_TOLERANCE = Temporal.Duration.from({ minutes: 2 }).total("seconds");
/**
 * Écart toléré, en secondes, une fois la course retrouvée, pour y rattacher ses autres arrêts : passé un
 * arrêt que seule une version dessert, tout le reste de la course peut se décaler de plusieurs minutes.
 */
const DRIFT_TOLERANCE = Temporal.Duration.from({ minutes: 15 }).total("seconds");
/**
 * Distance, en kilomètres, en deçà de laquelle deux quais de même nom sont le même arrêt : Pysae
 * place parfois un terminus sur le quai d'en face de celui que TCL dessert.
 */
const SIBLING_STOP_DISTANCE = 0.3;

/** Les deux GTFS à rapprocher. */
export type GtfsPair = { pysae: Gtfs; tcl: Gtfs };

/**
 * Le tronçon d'une course Pysae qu'assure une course de TCL : celle-ci, et pour chaque arrêt Pysae
 * qu'on y a retrouvé — par son `stop_sequence` —, l'arrêt de TCL qui lui correspond.
 */
export type MatchedSegment = { tripId: string; stops: Map<number, TripStop> };

/**
 * Retrouve dans le GTFS de TCL, parmi `candidates`, la ou les courses que décrit l'horaire Pysae
 * `stops`. Les deux GTFS partagent leurs arrêts mais pas leurs identifiants de course, et pas
 * toujours leur découpage : c'est le passage aux mêmes arrêts, aux mêmes heures, qui les rapproche.
 *
 * La course retenue est celle qui reprend le plus d'arrêts de l'horaire Pysae, dans l'ordre, chacun à
 * {@link MATCH_TOLERANCE} près (cf. `align`). Ses autres arrêts s'y rattachent ensuite plus
 * largement (cf. `realign`), et il lui en faut alors au moins la moitié : en deçà, ce n'est qu'une
 * course qui croise la même rue à la même heure.
 *
 * Une course Pysae peut en recouvrir deux chez TCL : la 130 y fait l'aller et le retour d'une traite,
 * que TCL décrit en deux courses. Ce qu'en laisse la première, à son début ou à sa fin, se cherche donc
 * à son tour — pour peu que cela fasse au moins trois arrêts, retrouvés à moitié.
 *
 * À reprise égale, la course qui rattache le plus d'arrêts l'emporte, puis celle dont l'identifiant
 * finit comme celui de la course Pysae — le même, ou le même numéro de course dans une autre version
 * de l'horaire (« 223_S3B-023AM_00201002 » pour « 139_139A-001AM_00201002 ») —, puis celle dont les
 * horaires s'écartent le moins. C'est ce qui sépare les courses doublées, qu'assurent deux véhicules
 * au même horaire.
 */
export function matchCourse(
	pair: GtfsPair,
	stops: readonly TripStop[],
	candidates: readonly (readonly [tripId: string, trip: Trip])[],
	pysaeTripId: string,
): MatchedSegment[] {
	const segments: MatchedSegment[] = [];
	const used = new Set<string>();
	const pending: { stops: readonly TripStop[]; minimum: number }[] = [{ stops, minimum: Math.min(stops.length, 2) }];

	for (let run = pending.shift(); run !== undefined; run = pending.shift()) {
		const best = bestCandidate(
			pair,
			run.stops,
			candidates.filter(([tripId]) => !used.has(tripId)),
			pysaeTripId,
		);
		if (best === undefined || best.stops.size < Math.max(run.minimum, run.stops.length / 2)) continue;

		const matched = best.stops;
		segments.push({ tripId: best.tripId, stops: matched });
		used.add(best.tripId);

		// Ce qu'elle laisse à l'une ou l'autre extrémité : la suite d'une boucle, ou ce qui la précède.
		const first = run.stops.findIndex(({ stopSequence }) => matched.has(stopSequence));
		const last = run.stops.findLastIndex(({ stopSequence }) => matched.has(stopSequence));
		const before = run.stops.slice(0, first);
		const after = run.stops.slice(last + 1);
		if (before.length >= 3) pending.push({ stops: before, minimum: 3 });
		if (after.length >= 3) pending.push({ stops: after, minimum: 3 });
	}

	return segments.sort((a, b) => Math.min(...a.stops.keys()) - Math.min(...b.stops.keys()));
}

/**
 * Une course de TCL mise en regard de l'horaire Pysae : ce que l'alignement en a retrouvé (`score`,
 * `deviation`), et les arrêts rattachés au bout du compte (`stops`).
 */
type Candidate = { tripId: string; stops: Map<number, TripStop>; score: number; deviation: number };

function bestCandidate(
	pair: GtfsPair,
	stops: readonly TripStop[],
	candidates: readonly (readonly [tripId: string, trip: Trip])[],
	pysaeTripId: string,
): Candidate | undefined {
	let best: Candidate | undefined;
	for (const [tripId, { stops: schedule }] of candidates) {
		const aligned = align(pair, stops, schedule);
		if (aligned.stops.size === 0) continue;

		const candidate = { ...aligned, tripId, stops: realign(pair, stops, schedule, aligned.stops) };
		if (best === undefined || isBetter(candidate, best, pysaeTripId)) best = candidate;
	}
	return best;
}

function isBetter(candidate: Candidate, best: Candidate, pysaeTripId: string): boolean {
	if (candidate.score !== best.score) return candidate.score > best.score;
	if (candidate.stops.size !== best.stops.size) return candidate.stops.size > best.stops.size;
	const suffix = sharedSuffix(candidate.tripId, pysaeTripId);
	const bestSuffix = sharedSuffix(best.tripId, pysaeTripId);
	if (suffix !== bestSuffix) return suffix > bestSuffix;
	return candidate.deviation < best.deviation;
}

/** Le nombre de caractères par lesquels deux identifiants finissent de même. */
function sharedSuffix(a: string, b: string): number {
	let length = 0;
	while (length < a.length && length < b.length && a[a.length - 1 - length] === b[b.length - 1 - length]) length += 1;
	return length;
}

/**
 * Aligne l'horaire Pysae sur celui d'une course de TCL : chaque arrêt Pysae y retrouve, dans l'ordre,
 * le premier arrêt suivant desservi à la même heure — au même quai, ou à son vis-à-vis, qui compte
 * moitié moins (cf. `placeWeight`).
 */
function align(
	pair: GtfsPair,
	stops: readonly TripStop[],
	schedule: readonly TripStop[],
): { stops: Map<number, TripStop>; score: number; deviation: number } {
	const matched = new Map<number, TripStop>();
	let score = 0;
	let deviation = 0;
	let cursor = 0;

	for (const stop of stops) {
		for (let index = cursor; index < schedule.length; index += 1) {
			const candidate = schedule[index] as TripStop;
			const gap = timeGap(candidate, stop);
			if (gap > MATCH_TOLERANCE) continue;

			const weight = placeWeight(pair, candidate.stopId, stop.stopId);
			if (weight === 0) continue;

			matched.set(stop.stopSequence, candidate);
			score += weight;
			deviation += gap;
			cursor = index + 1;
			break;
		}
	}

	return { stops: matched, score, deviation };
}

/**
 * Rattache à la course de TCL les arrêts Pysae que l'alignement a laissés de côté, pour peu qu'elle
 * les desserve à leur place — entre les arrêts qui encadrent chacun — et à
 * {@link DRIFT_TOLERANCE} près. Les deux versions de l'horaire divergent parfois en cours de
 * route : celle de Pysae dessert un arrêt de plus, et toute la fin de la course passe sept minutes
 * plus tard que chez TCL ; ou TCL a décalé ses horaires de quelques minutes après le premier arrêt. Ce
 * sont pourtant les mêmes arrêts, et Pysae y annonce des instants, non des retards : ils valent pour
 * la course de TCL.
 */
function realign(
	pair: GtfsPair,
	stops: readonly TripStop[],
	schedule: readonly TripStop[],
	anchors: ReadonlyMap<number, TripStop>,
): Map<number, TripStop> {
	const matched = new Map(anchors);
	const indexOf = new Map(schedule.map(({ stopSequence }, index) => [stopSequence, index]));
	const anchorIndex = (stop: TripStop) => {
		const anchor = anchors.get(stop.stopSequence);
		return anchor === undefined ? undefined : indexOf.get(anchor.stopSequence);
	};

	let lower = -1;
	stops.forEach((stop, position) => {
		const anchored = anchorIndex(stop);
		if (anchored !== undefined) {
			lower = anchored;
			return;
		}

		let upper = schedule.length;
		for (const next of stops.slice(position + 1)) {
			const index = anchorIndex(next);
			if (index !== undefined) {
				upper = index;
				break;
			}
		}

		for (let index = lower + 1; index < upper; index += 1) {
			const candidate = schedule[index] as TripStop;
			if (timeGap(candidate, stop) > DRIFT_TOLERANCE) continue;
			if (placeWeight(pair, candidate.stopId, stop.stopId) === 0) continue;

			matched.set(stop.stopSequence, candidate);
			lower = index;
			break;
		}
	});

	return matched;
}

/**
 * L'écart entre deux passages, infini si l'un n'a pas d'heure. L'arrivée de TCL se compare à l'arrivée
 * comme au départ Pysae : un terminus de boucle est l'arrivée de l'aller et le départ du retour.
 */
function timeGap(tclStop: TripStop, pysaeStop: TripStop): number {
	const gaps = [pysaeStop.arrival, pysaeStop.departure].map((time) => Math.abs(tclStop.arrival - time));
	return Math.min(...gaps.filter(Number.isFinite));
}

/**
 * Le quai de TCL est-il l'arrêt Pysae ? 2 s'il en porte l'identifiant, 1 s'il en est le vis-à-vis —
 * même nom, à moins de {@link SIBLING_STOP_DISTANCE} —, 0 sinon.
 *
 * Pysae reprend les identifiants de TCL, mais crée parfois ses propres arrêts sous des identifiants
 * que TCL donne à d'autres : « 20 » est un report à Meyzieu chez l'un, Acacias chez l'autre, à seize
 * kilomètres. Un même identifiant ne vaut donc qu'au même endroit. Quant au vis-à-vis, c'est souvent
 * le quai d'en face, ou le terminus que Pysae a recréé sous son propre identifiant.
 */
function placeWeight({ pysae, tcl }: GtfsPair, tclStopId: string, pysaeStopId: string): number {
	const tclStop = tcl.stops.get(tclStopId);
	const pysaeStop = pysae.stops.get(pysaeStopId);
	const namesake = tcl.stops.get(pysaeStopId);

	const tclPosition = tclStop?.position;
	const pysaePosition = pysaeStop?.position ?? namesake?.position;
	const distance = tclPosition && pysaePosition ? haversine(tclPosition, pysaePosition) : undefined;

	if (tclStopId === pysaeStopId) return distance === undefined || distance <= SIBLING_STOP_DISTANCE ? 2 : 0;
	if (distance === undefined || distance > SIBLING_STOP_DISTANCE) return 0;
	const tclName = normalizeStopName(tclStop?.name ?? "");
	return tclName === normalizeStopName(pysaeStop?.name ?? namesake?.name ?? "") ? 1 : 0;
}

/** Les deux GTFS n'écrivent pas les noms d'arrêt avec la même casse, ni les mêmes accents. */
function normalizeStopName(name: string): string {
	return name
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
}
