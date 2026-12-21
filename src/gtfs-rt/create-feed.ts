import GtfsRealtime from "gtfs-realtime-bindings";

const CANCELED = GtfsRealtime.transit_realtime.TripDescriptor.ScheduleRelationship.CANCELED;

export function createFeed(
	tripUpdates: Map<string, GtfsRealtime.transit_realtime.ITripUpdate> | null,
	vehiclePositions: Map<string, GtfsRealtime.transit_realtime.IVehiclePosition> | null,
	alertEntities: readonly GtfsRealtime.transit_realtime.IFeedEntity[] | null,
) {
	return GtfsRealtime.transit_realtime.FeedMessage.create({
		header: {
			gtfsRealtimeVersion: "2.0",
			incrementality: GtfsRealtime.transit_realtime.FeedHeader.Incrementality.FULL_DATASET,
			timestamp: Math.floor(Temporal.Now.instant().epochMilliseconds / 1000),
		},
		entity: [
			...(tripUpdates !== null
				? tripUpdates
						.entries()
						// Une course sans arrêt n'a rien à dire — sauf annulée par Pysae : le descripteur dit tout.
						.flatMap(([id, tripUpdate]) =>
							tripUpdate.stopTimeUpdate?.length || tripUpdate.trip?.scheduleRelationship === CANCELED
								? [{ id, tripUpdate }]
								: [],
						)
						.toArray()
				: []),
			...(vehiclePositions !== null
				? vehiclePositions
						.entries()
						.map(([id, vehicle]) => ({ id, vehicle }))
						.toArray()
				: []),
			...(alertEntities ?? []),
		],
	});
}
