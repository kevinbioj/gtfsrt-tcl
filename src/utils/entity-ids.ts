/**
 * L'identifiant d'entité d'une course : « ET:<trip_id>:<AAAAMMJJ> » quand la source dit sa journée de
 * service — Pysae, dont celle d'hier qui s'achève après minuit écraserait sinon celle d'aujourd'hui —,
 * « ET:<trip_id> » quand elle ne la dit pas, comme SIRI Lite.
 */
export function tripEntityId(tripId: string, date?: string | null): string {
	return date ? `ET:${tripId}:${date}` : `ET:${tripId}`;
}

/** L'identifiant d'entité d'un véhicule : « VM:<vehicle.id> » — « VM:KEOLIS_LYON:3210 ». */
export function vehicleEntityId(vehicleId: string): string {
	return `VM:${vehicleId}`;
}
