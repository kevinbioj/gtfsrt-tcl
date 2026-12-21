import type { Coordinates } from "../utils/geometry.js";
import { readOptionalTable, readTable } from "./read-table.js";

/** Une ligne, sous son nom commercial — « C1 », « T3 » —, ou à défaut son identifiant. */
export type Route = { name: string; agencyId: string | undefined };

export type Stop = { name: string; position: Coordinates | undefined };

/**
 * Un arrêt dans l'horaire théorique d'une course. Les heures se comptent en secondes depuis le minuit de
 * la journée de service — au-delà de 86 400 pour une course qui déborde sur le lendemain —, `NaN`
 * lorsque le GTFS ne les donne pas.
 */
export type TripStop = { stopSequence: number; stopId: string; arrival: number; departure: number };

/** Une course, ses arrêts rangés par `stop_sequence`. */
export type Trip = { routeId: string; directionId: number | undefined; serviceId: string; stops: TripStop[] };

export type ServiceCalendar = {
	/** Jours desservis, du lundi (indice 0) au dimanche (indice 6). */
	weekdays: boolean[];
	/** Bornes INCLUSES de validité, au format `AAAAMMJJ`. Vides si le fichier ne les déclare pas. */
	startDate: string;
	endDate: string;
};

/** Un GTFS statique, chaque table indexée par identifiant. */
export type Gtfs = {
	routes: Map<string, Route>;
	/** Les quais. Stations, entrées, nœuds et zones d'embarquement n'y figurent pas. */
	stops: Map<string, Stop>;
	trips: Map<string, Trip>;
	calendars: Map<string, ServiceCalendar>;
	/** serviceId → date `AAAAMMJJ` → `exception_type`. */
	calendarExceptions: Map<string, Map<string, number>>;
};

/** Lit un GTFS ; `keepsTripsOf` dit de quelles lignes garder les courses. */
export function parseGtfs(archive: Uint8Array, keepsTripsOf: (route: Route) => boolean = () => true): Gtfs {
	const routes = readRoutes(archive);
	return {
		routes,
		stops: readStops(archive),
		trips: readTrips(archive, (routeId) => {
			const route = routes.get(routeId);
			return route !== undefined && keepsTripsOf(route);
		}),
		calendars: readCalendars(archive),
		calendarExceptions: readCalendarExceptions(archive),
	};
}

export function routesNamed(gtfs: Gtfs, name: string): string[] {
	return [...gtfs.routes].filter(([, route]) => route.name === name).map(([routeId]) => routeId);
}

/** L'heure théorique à laquelle s'achève une course, dans l'unité de {@link TripStop} ; `NaN` si rien ne la dit. */
export function endOfTrip(trip: Trip | undefined): number {
	const times = trip?.stops.map(({ arrival, departure }) => (Number.isFinite(arrival) ? arrival : departure));
	return times?.findLast(Number.isFinite) ?? Number.NaN;
}

function readRoutes(archive: Uint8Array): Map<string, Route> {
	const routes = new Map<string, Route>();
	for (const row of readTable(archive, "routes.txt", ["route_id"], ["route_short_name", "agency_id"])) {
		const name = row.route_short_name.trim() || row.route_id;
		routes.set(row.route_id, { name, agencyId: row.agency_id || undefined });
	}
	return routes;
}

function readStops(archive: Uint8Array): Map<string, Stop> {
	const stops = new Map<string, Stop>();
	const optional = ["stop_lat", "stop_lon", "location_type"] as const;
	for (const row of readTable(archive, "stops.txt", ["stop_id", "stop_name"], optional)) {
		if (row.location_type !== "" && row.location_type !== "0") continue;
		const latitude = Number.parseFloat(row.stop_lat);
		const longitude = Number.parseFloat(row.stop_lon);
		const position = Number.isNaN(latitude) || Number.isNaN(longitude) ? undefined : { latitude, longitude };
		stops.set(row.stop_id, { name: row.stop_name, position });
	}
	return stops;
}

function readTrips(archive: Uint8Array, keepsRoute: (routeId: string) => boolean): Map<string, Trip> {
	const trips = new Map<string, Trip>();
	for (const row of readTable(archive, "trips.txt", ["trip_id", "route_id"], ["direction_id", "service_id"])) {
		if (!keepsRoute(row.route_id)) continue;
		trips.set(row.trip_id, {
			routeId: row.route_id,
			directionId: row.direction_id === "" ? undefined : Number(row.direction_id),
			serviceId: row.service_id,
			stops: [],
		});
	}

	const required = ["trip_id", "stop_id", "stop_sequence"] as const;
	for (const row of readTable(archive, "stop_times.txt", required, ["arrival_time", "departure_time"])) {
		trips.get(row.trip_id)?.stops.push({
			stopSequence: Number(row.stop_sequence),
			stopId: row.stop_id,
			arrival: parseServiceTime(row.arrival_time),
			departure: parseServiceTime(row.departure_time),
		});
	}
	for (const { stops } of trips.values()) stops.sort((a, b) => a.stopSequence - b.stopSequence);
	return trips;
}

function readCalendars(archive: Uint8Array): Map<string, ServiceCalendar> {
	const days = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;
	const calendars = new Map<string, ServiceCalendar>();
	for (const row of readOptionalTable(archive, "calendar.txt", ["service_id", ...days], ["start_date", "end_date"])) {
		calendars.set(row.service_id, {
			weekdays: days.map((day) => row[day] === "1"),
			startDate: row.start_date,
			endDate: row.end_date,
		});
	}
	return calendars;
}

function readCalendarExceptions(archive: Uint8Array): Map<string, Map<string, number>> {
	const exceptions = new Map<string, Map<string, number>>();
	for (const row of readOptionalTable(archive, "calendar_dates.txt", ["service_id", "date", "exception_type"])) {
		const dates = exceptions.get(row.service_id) ?? new Map<string, number>();
		exceptions.set(row.service_id, dates.set(row.date, Number(row.exception_type)));
	}
	return exceptions;
}

function parseServiceTime(value: string): number {
	const [hours, minutes, seconds = 0] = value.split(":").map((part) => Number.parseInt(part, 10));
	return hours === undefined || minutes === undefined ? Number.NaN : hours * 3600 + minutes * 60 + seconds;
}
