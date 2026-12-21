import GtfsRealtime from "gtfs-realtime-bindings";

import {
	type Expiring,
	type ExpiringRealtime,
	emptyRealtime,
	keepLatest,
	RETENTION,
	type TripUpdate,
	tripEntityId,
	type VehiclePosition,
	vehicleDescriptor,
	vehicleEntityId,
} from "../feed/realtime.js";
import { endOfTrip, type Gtfs, type Trip } from "../gtfs/gtfs.js";
import type { MatchedSegment } from "./match-course.js";
import type { ResolvedTrip, TripResolver } from "./trip-resolver.js";

type FeedMessage = GtfsRealtime.transit_realtime.IFeedMessage;
type StopTimeEvent = GtfsRealtime.transit_realtime.TripUpdate.IStopTimeEvent;
type StopTimeUpdate = GtfsRealtime.transit_realtime.TripUpdate.IStopTimeUpdate;
type TripDescriptor = GtfsRealtime.transit_realtime.ITripDescriptor;
type VehicleDescriptor = GtfsRealtime.transit_realtime.IVehicleDescriptor;

const { CANCELED, SCHEDULED } = GtfsRealtime.transit_realtime.TripDescriptor.ScheduleRelationship;
const STOP_SCHEDULED = GtfsRealtime.transit_realtime.TripUpdate.StopTimeUpdate.ScheduleRelationship.SCHEDULED;

/**
 * Traduit un relevé de Pysae dans les identifiants de TCL : ses courses — une course Pysae peut en
 * recouvrir deux —, leurs arrêts, renumérotés d'après lui, et ses véhicules. Une course introuvable dans
 * le GTFS de TCL est écartée ; son véhicule garde au moins sa ligne, si elle ne fait aucun doute.
 */
export function translate(feed: FeedMessage, resolver: TripResolver, operator: string): ExpiringRealtime {
	const realtime = emptyRealtime();
	const { tcl } = resolver.pair;
	resolver.keepDaysOf((feed.entity ?? []).map(({ tripUpdate, vehicle }) => (tripUpdate ?? vehicle)?.trip));

	for (const { tripUpdate } of feed.entity ?? []) {
		const resolved = resolver.resolve(tripUpdate?.trip);
		if (!tripUpdate || resolved === undefined) continue;
		for (const segment of resolved.segments) {
			const translated = translateTripUpdate(tripUpdate, resolved, segment, tcl, operator);
			if (translated !== undefined)
				keepLatest(realtime.tripUpdates, tripEntityId(segment.tripId, resolved.date), translated);
		}
	}

	// Après les trip updates : un véhicule expire avec la course qu'il assure.
	for (const { vehicle } of feed.entity ?? []) {
		const translated = vehicle && translateVehicle(vehicle, resolver, realtime.tripUpdates, operator);
		if (translated) keepLatest(realtime.vehiclePositions, vehicleEntityId(translated.id), translated.entry);
	}

	return realtime;
}

function translateTripUpdate(
	source: TripUpdate,
	resolved: ResolvedTrip,
	segment: MatchedSegment,
	tcl: Gtfs,
	operator: string,
): Expiring<TripUpdate> | undefined {
	const canceled = source.trip?.scheduleRelationship === CANCELED;
	const stopTimeUpdate = canceled
		? []
		: (source.stopTimeUpdate ?? []).flatMap((update) => translateStopTimeUpdate(update, resolved.pysaeTrip, segment));
	if (!canceled && stopTimeUpdate.length === 0) return undefined;

	const lastTime = Math.max(
		...stopTimeUpdate.map(({ arrival, departure }) => Number((departure ?? arrival)?.time ?? 0)),
	);
	// Annulée, elle ne dit plus rien de ses passages : c'est son arrivée théorique qui la fait expirer.
	const expiresAt =
		lastTime > 0 ? lastTime + RETENTION : scheduledExpiry(resolved.midnight, tcl.trips.get(segment.tripId));
	if (!Number.isFinite(expiresAt)) return undefined;

	return {
		value: {
			trip: tripDescriptor(tcl, segment.tripId, resolved.date, canceled ? CANCELED : SCHEDULED),
			stopTimeUpdate,
			timestamp: source.timestamp,
			vehicle: source.vehicle && translateVehicleDescriptor(source.vehicle, operator),
		},
		expiresAt,
	};
}

/** L'expiration d'une course dont la source n'annonce aucun passage ; `NaN` si l'horaire ne la dit pas. */
function scheduledExpiry(midnight: number, trip: Trip | undefined): number {
	return midnight + endOfTrip(trip) + RETENTION;
}

/**
 * Un passage annoncé par Pysae, rapporté à l'arrêt de TCL qui lui correspond dans ce tronçon. Pysae
 * donne des instants, jamais d'avance ni de retard : ce serait sur son horaire, pas sur celui de TCL.
 */
function translateStopTimeUpdate(
	update: StopTimeUpdate,
	pysaeTrip: Trip | undefined,
	segment: MatchedSegment,
): StopTimeUpdate[] {
	const stop = segment.stops.get(sequenceOf(update.stopSequence, update.stopId, pysaeTrip) ?? Number.NaN);
	if (stop === undefined) return [];

	const arrival = translateStopTimeEvent(update.arrival);
	const departure = translateStopTimeEvent(update.departure);
	const scheduleRelationship = update.scheduleRelationship ?? STOP_SCHEDULED;
	// Un arrêt desservi sans horaire n'apprend rien.
	if (arrival === undefined && departure === undefined && scheduleRelationship === STOP_SCHEDULED) return [];

	return [{ stopSequence: stop.stopSequence, stopId: stop.stopId, arrival, departure, scheduleRelationship }];
}

function translateStopTimeEvent(event: StopTimeEvent | null | undefined): StopTimeEvent | undefined {
	return event?.time ? { time: event.time, uncertainty: event.uncertainty } : undefined;
}

/**
 * Pysae laisse un véhicule sur sa dernière course tant qu'il n'en commence pas une autre, fût-il rentré
 * au dépôt : il ne se publie que tant que cette course vaut — tous tronçons confondus —, comme dans
 * SIRI Lite, qui ne connaît que les véhicules en course.
 */
function translateVehicle(
	source: VehiclePosition,
	resolver: TripResolver,
	tripUpdates: ReadonlyMap<string, Expiring<TripUpdate>>,
	operator: string,
): { id: string; entry: Expiring<VehiclePosition> } | undefined {
	const resolved = resolver.resolve(source.trip);
	if (!source.position || !source.vehicle || !source.timestamp || resolved === undefined) return undefined;

	const { tcl } = resolver.pair;
	const sequence = sequenceOf(source.currentStopSequence, source.stopId, resolved.pysaeTrip);
	const segment = segmentAt(resolved.segments, sequence);
	const stop = segment?.stops.get(sequence ?? Number.NaN);

	let trip: TripDescriptor | undefined;
	let tripExpiresAt: number;
	if (segment === undefined) {
		trip = routeDescriptor(resolver.tclRoutesOf(source.trip?.routeId));
		tripExpiresAt = scheduledExpiry(resolved.midnight, resolved.pysaeTrip);
	} else {
		trip = tripDescriptor(tcl, segment.tripId, resolved.date, SCHEDULED);
		const expirations = resolved.segments.map(
			({ tripId }) =>
				tripUpdates.get(tripEntityId(tripId, resolved.date))?.expiresAt ??
				scheduledExpiry(resolved.midnight, tcl.trips.get(tripId)),
		);
		tripExpiresAt = Math.max(...expirations.filter(Number.isFinite));
	}
	if (trip === undefined || !Number.isFinite(tripExpiresAt)) return undefined;

	const vehicle = translateVehicleDescriptor(source.vehicle, operator);
	return {
		id: vehicle.id,
		entry: {
			value: {
				trip,
				position: source.position,
				currentStopSequence: stop?.stopSequence,
				stopId: stop?.stopId,
				currentStatus: stop !== undefined ? source.currentStatus : undefined,
				timestamp: source.timestamp,
				congestionLevel: source.congestionLevel,
				occupancyStatus: source.occupancyStatus,
				vehicle,
			},
			expiresAt: Math.min(Number(source.timestamp) + RETENTION, tripExpiresAt),
		},
	};
}

function translateVehicleDescriptor(vehicle: VehicleDescriptor, operator: string) {
	return {
		...vehicleDescriptor(operator, vehicle.label ?? `UNKNOWN_${vehicle.id}`),
		licensePlate: vehicle.licensePlate || undefined,
	};
}

function tripDescriptor(
	tcl: Gtfs,
	tripId: string,
	startDate: string,
	scheduleRelationship: GtfsRealtime.transit_realtime.TripDescriptor.ScheduleRelationship,
): TripDescriptor {
	const trip = tcl.trips.get(tripId);
	return { tripId, routeId: trip?.routeId, directionId: trip?.directionId, startDate, scheduleRelationship };
}

/** Course introuvable : la ligne, si elle ne fait aucun doute, vaut mieux que rien. */
function routeDescriptor(routeIds: readonly string[]): TripDescriptor | undefined {
	return routeIds.length === 1 ? { routeId: routeIds[0] } : undefined;
}

/** Le `stop_sequence` d'un arrêt chez Pysae, qui ne donne parfois que son `stop_id`. */
function sequenceOf(
	stopSequence: number | null | undefined,
	stopId: string | null | undefined,
	pysaeTrip: Trip | undefined,
): number | undefined {
	return stopSequence ?? pysaeTrip?.stops.find((stop) => stop.stopId === stopId)?.stopSequence;
}

/** Le tronçon où se trouve l'arrêt Pysae `sequence` : celui qui l'encadre, sinon le premier. */
function segmentAt(segments: readonly MatchedSegment[], sequence: number | undefined): MatchedSegment | undefined {
	const around = segments.find(({ stops }) => {
		const sequences = [...stops.keys()];
		return sequence !== undefined && sequence >= Math.min(...sequences) && sequence <= Math.max(...sequences);
	});
	return around ?? segments[0];
}
