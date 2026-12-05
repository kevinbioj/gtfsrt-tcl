import { setTimeout } from "node:timers/promises";
import { parentPort } from "node:worker_threads";
import GtfsRealtime from "gtfs-realtime-bindings";
import { match, P } from "ts-pattern";

import { REFRESH_INTERVAL } from "./config.js";
import { useRealtimeStore } from "./gtfs-rt/use-realtime-store.js";
import { fetchEstimatedTimetable } from "./siri-lite/estimated-timetable.js";
import type { VehicleMonitoringResponse } from "./siri-lite/responses.js";
import { fetchVehicleMonitoring } from "./siri-lite/vehicle-monitoring.js";
import type { RealtimeSnapshot } from "./types.js";
import { tripEntityId, vehicleEntityId } from "./utils/entity-ids.js";
import { extractTripId } from "./utils/extract-trip-id.js";
import { lineIdToNumber } from "./utils/line-id-2-number.js";
import { getOperatorByLine } from "./utils/operator-by-line.js";
import { parseSiriRef } from "./utils/parse-siri.js";

const store = useRealtimeStore();

// Le thread principal assemble les feeds : il y ajoute les modifications et les infos trafic.
store.flush = () => {
	const message: RealtimeSnapshot = {
		tripUpdates: store.tripUpdates,
		vehiclePositions: store.vehiclePositions,
	};

	parentPort?.postMessage(message);
};

type VehicleActivity = VehicleMonitoringResponse["VehicleMonitoringDelivery"][number]["VehicleActivity"][number];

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
function monitoredCallTripUpdate(
	vehicleActivity: VehicleActivity,
	tripId: string,
): GtfsRealtime.transit_realtime.ITripUpdate | undefined {
	const { MonitoredCall, Delay, VehicleStatus, LineRef, DirectionRef } = vehicleActivity.MonitoredVehicleJourney;
	if (VehicleStatus === "AT_ORIGIN" || Delay === undefined) return undefined;

	let delay: number;
	try {
		delay = Math.round(Temporal.Duration.from(Delay).total("seconds"));
	} catch {
		return undefined;
	}

	// L'heure de départ seule, pour l'arrivée aussi : c'est celle du GTFS, alors que l'arrivée théorique
	// du `MonitoredCall` tombe souvent quelques secondes APRÈS le départ — un arrêt incohérent.
	const time = Math.floor(Temporal.Instant.from(MonitoredCall.AimedDepartureTime).epochMilliseconds / 1000) + delay;

	return {
		stopTimeUpdate: [
			{
				arrival: { time, delay },
				departure: { time, delay },
				stopId: parseSiriRef(MonitoredCall.StopPointRef.value),
				stopSequence: MonitoredCall.Order,
				scheduleRelationship: GtfsRealtime.transit_realtime.TripUpdate.StopTimeUpdate.ScheduleRelationship.SCHEDULED,
			},
		],
		timestamp: Math.floor(Temporal.Instant.from(vehicleActivity.RecordedAtTime).epochMilliseconds / 1000),
		trip: {
			routeId: parseSiriRef(LineRef.value),
			directionId: DirectionRef.value === "outbound" ? 0 : 1,
			tripId,
			scheduleRelationship: GtfsRealtime.transit_realtime.TripDescriptor.ScheduleRelationship.SCHEDULED,
		},
	};
}

console.log("|> Worker started, starting update loop");

while (true) {
	console.log("|> Updating entities");
	const startedAt = Date.now();
	let error: unknown | undefined;

	try {
		console.log("		◘ Fetching estimated timetable");
		const estimatedTimetable = await fetchEstimatedTimetable();

		const timetableVehicleJourneys = estimatedTimetable.Siri.ServiceDelivery.EstimatedTimetableDelivery.flatMap(
			({ EstimatedJourneyVersionFrame }) => EstimatedJourneyVersionFrame ?? [],
		).flatMap(({ EstimatedVehicleJourney }) => EstimatedVehicleJourney ?? []);

		const firstCallByJourney = new Map<string, { Order: number; StopPointRef?: string }>();

		console.log("			• Computing trip updates");
		for (const vehicleJourney of timetableVehicleJourneys) {
			const tripId = extractTripId(vehicleJourney.FramedVehicleJourneyRef.DatedVehicleJourneyRef);

			const stopTimeUpdates = vehicleJourney.EstimatedCalls.EstimatedCall.toSorted((a, b) => a.Order - b.Order).flatMap(
				(estimatedCall) => {
					const hasRealtime =
						typeof estimatedCall.ExpectedArrivalTime !== "undefined" ||
						typeof estimatedCall.ExpectedDepartureTime !== "undefined";

					const partialStopTime = {
						stopId: estimatedCall.StopPointRef ? parseSiriRef(estimatedCall.StopPointRef.value) : undefined,
						stopSequence: estimatedCall.Order,
					} as const;

					if (!hasRealtime) {
						return [];
					}

					return {
						arrival:
							typeof estimatedCall.ExpectedArrivalTime !== "undefined"
								? {
										time: Math.floor(Temporal.Instant.from(estimatedCall.ExpectedArrivalTime).epochMilliseconds / 1000),
										delay: Temporal.Instant.from(estimatedCall.ExpectedArrivalTime)
											.since(estimatedCall.AimedArrivalTime)
											.total("seconds"),
									}
								: undefined,
						departure:
							typeof estimatedCall.ExpectedDepartureTime !== "undefined"
								? {
										time: Math.floor(
											Temporal.Instant.from(estimatedCall.ExpectedDepartureTime).epochMilliseconds / 1000,
										),
										delay: Temporal.Instant.from(estimatedCall.ExpectedDepartureTime)
											.since(estimatedCall.AimedDepartureTime)
											.total("seconds"),
									}
								: undefined,
						...partialStopTime,
						scheduleRelationship:
							GtfsRealtime.transit_realtime.TripUpdate.StopTimeUpdate.ScheduleRelationship.SCHEDULED,
					};
				},
			);

			if (tripId === undefined) continue;
			store.tripUpdates.set(tripEntityId(tripId), {
				stopTimeUpdate: stopTimeUpdates,
				timestamp: Math.floor(Temporal.Instant.from(vehicleJourney.RecordedAtTime).epochMilliseconds / 1000),
				trip: {
					routeId: parseSiriRef(vehicleJourney.LineRef.value),
					directionId: vehicleJourney.DirectionRef.value === "outbound" ? 0 : 1,
					tripId,
					scheduleRelationship: GtfsRealtime.transit_realtime.TripDescriptor.ScheduleRelationship.SCHEDULED,
				},
			});

			const firstJourneyCall = stopTimeUpdates[0];
			if (tripId !== undefined && firstJourneyCall !== undefined) {
				firstCallByJourney.set(tripId, {
					Order: firstJourneyCall.stopSequence,
					StopPointRef: firstJourneyCall.stopId,
				});
			}
		}
		console.log(`			✓ Processed ${timetableVehicleJourneys.length} trip updates`);

		// ---

		console.log("		◘ Fetching vehicle monitoring");
		const vehicleMonitoring = await fetchVehicleMonitoring();

		const vehicleActivities = vehicleMonitoring.Siri.ServiceDelivery.VehicleMonitoringDelivery.flatMap(
			({ VehicleActivity }) => VehicleActivity ?? [],
		);

		console.log("			• Computing vehicle positions");
		for (const vehicleActivity of vehicleActivities) {
			const routeId = parseSiriRef(vehicleActivity.MonitoredVehicleJourney.LineRef.value);
			const [, , , vehicleId] = vehicleActivity.VehicleMonitoringRef.value.split(":");
			if (vehicleId === undefined) {
				continue;
			}

			let operatorRef = "INCONNU";

			if (routeId !== undefined) {
				const routeNumber = lineIdToNumber[routeId];
				if (routeNumber !== undefined) {
					operatorRef = getOperatorByLine(routeNumber, vehicleId) ?? "INCONNU";
				}
			}

			const tripId = extractTripId(
				vehicleActivity.MonitoredVehicleJourney.FramedVehicleJourneyRef.DatedVehicleJourneyRef,
			);

			// L'Estimated Timetable n'annonce rien de cette course : c'est le Vehicle Monitoring qui en parle.
			if (tripId !== undefined && !firstCallByJourney.has(tripId)) {
				const tripUpdate = monitoredCallTripUpdate(vehicleActivity, tripId);
				if (tripUpdate !== undefined) store.tripUpdates.set(tripEntityId(tripId), tripUpdate);
			}

			const firstJourneyCall = tripId !== undefined ? firstCallByJourney.get(tripId) : undefined;
			let currentStatus: GtfsRealtime.transit_realtime.VehiclePosition.VehicleStopStatus | undefined;
			let currentStopSequence: number | undefined;
			let stopId: string | undefined;

			if (firstJourneyCall !== undefined) {
				const atStop = firstJourneyCall.Order === vehicleActivity.MonitoredVehicleJourney.MonitoredCall.Order;
				currentStatus = atStop
					? GtfsRealtime.transit_realtime.VehiclePosition.VehicleStopStatus.STOPPED_AT
					: GtfsRealtime.transit_realtime.VehiclePosition.VehicleStopStatus.INCOMING_AT;
				currentStopSequence = atStop
					? vehicleActivity.MonitoredVehicleJourney.MonitoredCall.Order
					: firstJourneyCall.Order;
				stopId = atStop
					? parseSiriRef(vehicleActivity.MonitoredVehicleJourney.MonitoredCall.StopPointRef.value)
					: firstJourneyCall.StopPointRef;
			}

			store.vehiclePositions.set(vehicleEntityId(`${operatorRef}:${vehicleId}`), {
				currentStatus,
				currentStopSequence,
				occupancyStatus: match(vehicleActivity.MonitoredVehicleJourney.Occupancy)
					.with("FULL", () => GtfsRealtime.transit_realtime.VehiclePosition.OccupancyStatus.FULL)
					.with(
						"CRUSH_STANDING_ROOM_ONLY",
						() => GtfsRealtime.transit_realtime.VehiclePosition.OccupancyStatus.CRUSHED_STANDING_ROOM_ONLY,
					)
					.with(
						"STANDING_ROOM_ONLY",
						() => GtfsRealtime.transit_realtime.VehiclePosition.OccupancyStatus.STANDING_ROOM_ONLY,
					)
					.with(
						P.union("FEW_SEATS_AVAILABLE", "STANDING_AVAILABLE"),
						() => GtfsRealtime.transit_realtime.VehiclePosition.OccupancyStatus.FEW_SEATS_AVAILABLE,
					)
					.with(
						P.union("SEATS_AVAILABLE", "MANY_SEATS_AVAILABLE"),
						() => GtfsRealtime.transit_realtime.VehiclePosition.OccupancyStatus.MANY_SEATS_AVAILABLE,
					)
					.with("EMPTY", () => GtfsRealtime.transit_realtime.VehiclePosition.OccupancyStatus.EMPTY)
					.with(
						"NOT_ACCEPTING_PASSENGERS",
						() => GtfsRealtime.transit_realtime.VehiclePosition.OccupancyStatus.NOT_ACCEPTING_PASSENGERS,
					)
					.otherwise(() => undefined),
				position: {
					latitude: vehicleActivity.MonitoredVehicleJourney.VehicleLocation.Latitude,
					longitude: vehicleActivity.MonitoredVehicleJourney.VehicleLocation.Longitude,
					bearing: vehicleActivity.MonitoredVehicleJourney.Bearing,
				},
				stopId,
				timestamp: Math.floor(Temporal.Instant.from(vehicleActivity.RecordedAtTime).epochMilliseconds / 1000),
				trip: {
					routeId: parseSiriRef(vehicleActivity.MonitoredVehicleJourney.LineRef.value),
					directionId: vehicleActivity.MonitoredVehicleJourney.DirectionRef.value === "outbound" ? 0 : 1,
					tripId,
					scheduleRelationship: GtfsRealtime.transit_realtime.TripDescriptor.ScheduleRelationship.SCHEDULED,
				},
				vehicle: {
					id: `${operatorRef}:${vehicleId}`,
					label: `${operatorRef}:${vehicleId}`,
				},
			});
		}

		store.flush();
		console.log(`			✓ Processed ${vehicleActivities.length} vehicle positions`);
	} catch (cause) {
		error = cause;
	} finally {
		const duration = Date.now() - startedAt;
		const waitingTime = Math.max(REFRESH_INTERVAL - duration, 5000);

		if (error === undefined) {
			console.log(`✓ Done updating in ${duration}ms, waiting for ${waitingTime}ms.`);
		} else {
			console.error(`✘ Unable to update entities, retrying in ${waitingTime}ms.`, error);
		}

		await setTimeout(waitingTime);
	}
}
