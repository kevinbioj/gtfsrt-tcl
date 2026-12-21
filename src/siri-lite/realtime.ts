import GtfsRealtime from "gtfs-realtime-bindings";

import {
	dropExpired,
	type Expiring,
	emptyRealtime,
	RETENTION,
	type TripUpdate,
	tripEntityId,
	type VehiclePosition,
	vehicleDescriptor,
	vehicleEntityId,
} from "../feed/realtime.js";
import { fetchEstimatedJourneys, fetchVehicleActivities } from "./client.js";
import { operatorOf } from "./line-operators.js";
import { parseSiriRef, parseTripRef } from "./refs.js";
import type { EstimatedCall, EstimatedVehicleJourney, MonitoredCall, VehicleActivity } from "./responses.js";

type StopTimeUpdate = GtfsRealtime.transit_realtime.TripUpdate.IStopTimeUpdate;

const { TripDescriptor } = GtfsRealtime.transit_realtime;
const { StopTimeUpdate } = GtfsRealtime.transit_realtime.TripUpdate;
const { OccupancyStatus, VehicleStopStatus } = GtfsRealtime.transit_realtime.VehiclePosition;

/** Délai, en secondes, au-delà de l'heure théorique d'arrivée au terminus où une course se publie encore. */
const TERMINUS_GRACE = 120;

/**
 * Durée minimale de publication, en secondes, de ce que la source vient de citer : l'Estimated Timetable
 * garde des courses dont l'horodatage a parfois trois quarts d'heure. De quoi tenir jusqu'au relevé suivant.
 */
const LISTED_GRACE = 60;

/** Le temps réel de SIRI Lite, course par course et véhicule par véhicule. */
export function createSiriRealtime() {
	const entities = emptyRealtime();

	return {
		entities,

		async refresh(): Promise<void> {
			const journeys = await fetchEstimatedJourneys();
			const activities = await fetchVehicleActivities().catch((cause) => {
				console.error("✘ Unable to update SIRI Lite vehicles, keeping the previous ones.", cause);
				return undefined;
			});

			const { tripUpdates, vehiclePositions } = translate(journeys, activities ?? []);
			for (const [tripId, tripUpdate] of tripUpdates) {
				const id = tripEntityId(tripId);
				if (tripUpdate.stopTimeUpdate?.length)
					entities.tripUpdates.set(id, expiring(tripUpdate, scheduledEnd(tripUpdate)));
				// Sans le Vehicle Monitoring, rien ne dit qu'une course en retard n'a plus d'horaire.
				else if (activities !== undefined) entities.tripUpdates.delete(id);
			}
			for (const vehicle of vehiclePositions)
				entities.vehiclePositions.set(vehicleEntityId(vehicle.vehicle.id), expiring(vehicle));
			dropExpired(entities);
			console.log(`✓ SIRI Lite: ${tripUpdates.size} trips and ${vehiclePositions.length} vehicles received.`);
		},
	};
}

function expiring<T extends TripUpdate | VehiclePosition>(value: T, scheduledEnd = 0): Expiring<T> {
	const expiresAt = Math.max(
		Number(value.timestamp) + RETENTION,
		scheduledEnd + TERMINUS_GRACE,
		Date.now() / 1000 + LISTED_GRACE,
	);
	return { value, expiresAt };
}

function scheduledEnd({ stopTimeUpdate }: TripUpdate): number | undefined {
	const terminus = stopTimeUpdate?.at(-1)?.arrival;
	return terminus?.time ? Number(terminus.time) - (terminus.delay ?? 0) : undefined;
}

/** Traduit un relevé. Une course dont la source n'annonce aucun horaire a un trip update sans arrêt. */
function translate(journeys: readonly EstimatedVehicleJourney[], activities: readonly VehicleActivity[]) {
	const estimated = new Map<string, TripUpdate>();
	for (const journey of journeys) {
		const tripId = parseTripRef(journey.FramedVehicleJourneyRef.DatedVehicleJourneyRef);
		if (tripId !== undefined) estimated.set(tripId, estimatedTripUpdate(journey, tripId));
	}

	const tripUpdates = new Map(estimated);
	const vehiclePositions = activities.flatMap((activity) => {
		const vehicleNumber = parseSiriRef(activity.VehicleMonitoringRef.value);
		if (vehicleNumber === undefined) return [];

		const tripId = parseTripRef(activity.MonitoredVehicleJourney.FramedVehicleJourneyRef.DatedVehicleJourneyRef);
		const nextStop = tripId === undefined ? undefined : estimated.get(tripId)?.stopTimeUpdate?.[0];
		if (tripId !== undefined && nextStop === undefined) {
			const tripUpdate = monitoredTripUpdate(activity, tripId);
			if (tripUpdate !== undefined) tripUpdates.set(tripId, tripUpdate);
		}
		return [vehiclePosition(activity, vehicleNumber, tripId, nextStop)];
	});

	return { tripUpdates, vehiclePositions };
}

function estimatedTripUpdate(journey: EstimatedVehicleJourney, tripId: string): TripUpdate {
	return {
		stopTimeUpdate: journey.EstimatedCalls.EstimatedCall.toSorted((a, b) => a.Order - b.Order).flatMap(
			estimatedStopTimeUpdate,
		),
		timestamp: epochSeconds(journey.RecordedAtTime),
		trip: tripDescriptor(journey, tripId),
	};
}

function estimatedStopTimeUpdate(call: EstimatedCall): StopTimeUpdate[] {
	if (call.ExpectedArrivalTime === undefined && call.ExpectedDepartureTime === undefined) return [];
	return [
		{
			arrival: stopTimeEvent(call.ExpectedArrivalTime, call.AimedArrivalTime),
			departure: stopTimeEvent(call.ExpectedDepartureTime, call.AimedDepartureTime),
			stopId: call.StopPointRef && parseSiriRef(call.StopPointRef.value),
			stopSequence: call.Order,
			scheduleRelationship: StopTimeUpdate.ScheduleRelationship.SCHEDULED,
		},
	];
}

function stopTimeEvent(expected: string | undefined, aimed: string) {
	if (expected === undefined) return undefined;
	return {
		time: epochSeconds(expected),
		delay: Temporal.Instant.from(expected).since(aimed).total("seconds"),
	};
}

/**
 * Le trip update d'une course que le Vehicle Monitoring suit mais pour laquelle l'Estimated Timetable
 * n'annonce aucun horaire : son dernier arrêt atteint (`MonitoredCall`), décalé du retard du véhicule.
 *
 * L'Estimated Timetable cesse d'annoncer les arrêts dont l'heure théorique est passée, puis retire la
 * course entière passé son heure théorique d'arrivée au terminus, qu'elle soit arrivée ou non : un
 * véhicule en retard finit sa course sans le moindre arrêt à venir. Le Vehicle Monitoring, lui, le
 * suit jusqu'au bout, avec un retard qui concorde à la minute près avec celui de l'Estimated
 * Timetable tant que celui-ci en parle. Un seul arrêt suffit : le retard se propage aux suivants,
 * comme le prévoit GTFS-RT.
 *
 * Un véhicule `AT_ORIGIN` n'a pas commencé sa course, et son retard n'apprend rien : il est écarté.
 */
function monitoredTripUpdate(activity: VehicleActivity, tripId: string): TripUpdate | undefined {
	const { MonitoredCall, Delay, VehicleStatus } = activity.MonitoredVehicleJourney;
	if (VehicleStatus === "AT_ORIGIN" || Delay === undefined) return undefined;

	let delay: number;
	try {
		delay = Math.round(Temporal.Duration.from(Delay).total("seconds"));
	} catch {
		return undefined;
	}

	// L'heure de départ seule, pour l'arrivée aussi : c'est celle du GTFS, alors que l'arrivée théorique
	// du `MonitoredCall` tombe souvent quelques secondes APRÈS le départ — un arrêt incohérent.
	const time = epochSeconds(MonitoredCall.AimedDepartureTime) + delay;

	return {
		stopTimeUpdate: [
			{
				arrival: { time, delay },
				departure: { time, delay },
				stopId: parseSiriRef(MonitoredCall.StopPointRef.value),
				stopSequence: MonitoredCall.Order,
				scheduleRelationship: StopTimeUpdate.ScheduleRelationship.SCHEDULED,
			},
		],
		timestamp: epochSeconds(activity.RecordedAtTime),
		trip: tripDescriptor(activity.MonitoredVehicleJourney, tripId),
	};
}

function vehiclePosition(
	activity: VehicleActivity,
	vehicleNumber: string,
	tripId: string | undefined,
	nextStop: StopTimeUpdate | undefined,
) {
	const journey = activity.MonitoredVehicleJourney;
	const operator = operatorOf(parseSiriRef(journey.LineRef.value), vehicleNumber);
	return {
		...stopStatus(journey.MonitoredCall, nextStop),
		occupancyStatus: occupancyStatuses[journey.Occupancy ?? ""],
		position: {
			latitude: journey.VehicleLocation.Latitude,
			longitude: journey.VehicleLocation.Longitude,
			bearing: journey.Bearing,
		},
		timestamp: epochSeconds(activity.RecordedAtTime),
		trip: tripDescriptor(journey, tripId),
		vehicle: vehicleDescriptor(operator, vehicleNumber),
	} satisfies VehiclePosition;
}

function stopStatus(monitoredCall: MonitoredCall, nextStop: StopTimeUpdate | undefined): VehiclePosition {
	if (nextStop === undefined) return {};
	if (nextStop.stopSequence !== monitoredCall.Order) {
		return {
			currentStatus: VehicleStopStatus.INCOMING_AT,
			currentStopSequence: nextStop.stopSequence,
			stopId: nextStop.stopId,
		};
	}
	return {
		currentStatus: VehicleStopStatus.STOPPED_AT,
		currentStopSequence: monitoredCall.Order,
		stopId: parseSiriRef(monitoredCall.StopPointRef.value),
	};
}

const occupancyStatuses: Record<string, GtfsRealtime.transit_realtime.VehiclePosition.OccupancyStatus> = {
	EMPTY: OccupancyStatus.EMPTY,
	MANY_SEATS_AVAILABLE: OccupancyStatus.MANY_SEATS_AVAILABLE,
	SEATS_AVAILABLE: OccupancyStatus.MANY_SEATS_AVAILABLE,
	FEW_SEATS_AVAILABLE: OccupancyStatus.FEW_SEATS_AVAILABLE,
	STANDING_AVAILABLE: OccupancyStatus.FEW_SEATS_AVAILABLE,
	STANDING_ROOM_ONLY: OccupancyStatus.STANDING_ROOM_ONLY,
	CRUSH_STANDING_ROOM_ONLY: OccupancyStatus.CRUSHED_STANDING_ROOM_ONLY,
	FULL: OccupancyStatus.FULL,
	NOT_ACCEPTING_PASSENGERS: OccupancyStatus.NOT_ACCEPTING_PASSENGERS,
};

function tripDescriptor(
	{ LineRef, DirectionRef }: Pick<EstimatedVehicleJourney, "LineRef" | "DirectionRef">,
	tripId: string | undefined,
) {
	return {
		routeId: parseSiriRef(LineRef.value),
		directionId: DirectionRef.value === "outbound" ? 0 : 1,
		tripId,
		scheduleRelationship: TripDescriptor.ScheduleRelationship.SCHEDULED,
	};
}

function epochSeconds(instant: string): number {
	return Math.floor(Temporal.Instant.from(instant).epochMilliseconds / 1000);
}
