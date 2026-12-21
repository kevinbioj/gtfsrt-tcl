/** Rayon moyen de la Terre, en kilomètres. */
const EARTH_RADIUS = 6371.0088;

const DEGREES_TO_RADIANS = Math.PI / 180;

export type Coordinates = { latitude: number; longitude: number };

/** Distance à vol d'oiseau entre deux points, en kilomètres. */
export function haversine(from: Coordinates, to: Coordinates): number {
	const deltaLatitude = (to.latitude - from.latitude) * DEGREES_TO_RADIANS;
	const deltaLongitude = (to.longitude - from.longitude) * DEGREES_TO_RADIANS;

	const chord =
		Math.sin(deltaLatitude / 2) ** 2 +
		Math.cos(from.latitude * DEGREES_TO_RADIANS) *
			Math.cos(to.latitude * DEGREES_TO_RADIANS) *
			Math.sin(deltaLongitude / 2) ** 2;

	return 2 * EARTH_RADIUS * Math.asin(Math.min(1, Math.sqrt(chord)));
}
