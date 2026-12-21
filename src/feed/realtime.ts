import type GtfsRealtime from "gtfs-realtime-bindings";

export type FeedEntity = GtfsRealtime.transit_realtime.IFeedEntity;
export type TripUpdate = GtfsRealtime.transit_realtime.ITripUpdate;
export type VehiclePosition = GtfsRealtime.transit_realtime.IVehiclePosition;

/** Un état du temps réel : trip updates et positions, par identifiant d'entité. */
export type Realtime = { tripUpdates: Map<string, TripUpdate>; vehiclePositions: Map<string, VehiclePosition> };

/** Une valeur, et l'instant — en secondes epoch — au-delà duquel elle ne se publie plus. */
export type Expiring<T> = { value: T; expiresAt: number };

export type ExpiringRealtime = {
	tripUpdates: Map<string, Expiring<TripUpdate>>;
	vehiclePositions: Map<string, Expiring<VehiclePosition>>;
};

/** Durée, en secondes, pendant laquelle se publie encore ce que sa source ne rafraîchit plus. */
export const RETENTION = Temporal.Duration.from({ minutes: 10 }).total("seconds");

export function emptyRealtime(): ExpiringRealtime {
	return { tripUpdates: new Map(), vehiclePositions: new Map() };
}

/** Range l'entrée sous `id`, à moins qu'une plus récente n'y soit déjà. */
export function keepLatest<T extends TripUpdate | VehiclePosition>(
	entities: Map<string, Expiring<T>>,
	id: string,
	entry: Expiring<T>,
) {
	const current = entities.get(id);
	if (current === undefined || Number(entry.value.timestamp ?? 0) > Number(current.value.timestamp ?? 0))
		entities.set(id, entry);
}

export function dropExpired({ tripUpdates, vehiclePositions }: ExpiringRealtime) {
	const now = Date.now() / 1000;
	for (const entities of [tripUpdates, vehiclePositions])
		for (const [id, { expiresAt }] of entities) if (expiresAt < now) entities.delete(id);
}

export function valuesOf({ tripUpdates, vehiclePositions }: ExpiringRealtime): Realtime {
	const unwrap = <T>(entities: Map<string, Expiring<T>>) =>
		new Map(entities.entries().map(([id, { value }]) => [id, value]));
	return { tripUpdates: unwrap(tripUpdates), vehiclePositions: unwrap(vehiclePositions) };
}

/** `base` complété de `priority`, à qui revient toute course et tout véhicule que les deux suivent. */
export function overlay(base: Realtime, priority: Realtime): Realtime {
	// Par `trip_id`, et non par identifiant d'entité : seules certaines sources y mettent la journée.
	const claimed = new Set(priority.tripUpdates.values().map(({ trip }) => trip?.tripId));
	const unclaimed = base.tripUpdates.entries().filter(([, { trip }]) => !claimed.has(trip?.tripId));
	return {
		tripUpdates: new Map([...unclaimed, ...priority.tripUpdates]),
		vehiclePositions: new Map([...base.vehiclePositions, ...priority.vehiclePositions]),
	};
}

/**
 * L'identifiant d'entité d'une course. La journée de service y figure quand la source la dit : une course
 * d'hier qui s'achève après minuit écraserait sinon celle d'aujourd'hui.
 */
export function tripEntityId(tripId: string, date?: string): string {
	return date === undefined ? `ET:${tripId}` : `ET:${tripId}:${date}`;
}

export function vehicleEntityId(vehicleId: string): string {
	return `VM:${vehicleId}`;
}

export function alertEntityId(alertNumber: string): string {
	return `SA:${alertNumber}`;
}

/** Un véhicule, nommé d'après l'opérateur qui le fait rouler et son numéro de parc : « KEOLIS_LYON:3210 ». */
export function vehicleDescriptor(operator: string, number: string) {
	const id = `${operator}:${number}`;
	return { id, label: id };
}
