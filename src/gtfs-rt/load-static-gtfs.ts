import type { Coordinates } from "../utils/geometry.js";
import { parseCsv, readArchiveFile, readStopTimes, type StopTimes } from "./gtfs-files.js";
import { type PackedTables, packLayouts, packTrips, type StopLayout } from "./packed-tables.js";
import { type LoadedGtfs, type ServiceCalendar, signatureOf, type TripMeta } from "./use-static-gtfs.js";

/**
 * Télécharge et lit le GTFS statique. `undefined` en cas d'échec — l'appelant garde alors le GTFS
 * qu'il a déjà. Destiné au processus de chargement : la lecture tient la boucle d'événements plusieurs
 * secondes, et coûte bien plus de mémoire que ce qu'elle produit.
 */
export async function loadGtfs(
	url: string,
): Promise<{ data: LoadedGtfs; packed: PackedTables; signature: string | null } | undefined> {
	console.log("➔ Fetching static GTFS.");
	const startedAt = performance.now();

	try {
		const response = await fetch(url);
		if (!response.ok) {
			console.error(`✘ Failed to fetch static GTFS (HTTP ${response.status}).`);
			return undefined;
		}

		const signature = signatureOf(response);
		const archive = new Uint8Array(await response.arrayBuffer());
		/** Construit un index depuis un fichier, vide si l'archive ne le porte pas : le fichier ne survit pas à l'appel. */
		const build = <T>(name: string, builder: (csv: Uint8Array) => T): T =>
			builder(readArchiveFile(archive, name) ?? new Uint8Array());

		const stopsFile = readArchiveFile(archive, "stops.txt");
		const tripsFile = readArchiveFile(archive, "trips.txt");
		if (!stopsFile || !tripsFile) {
			console.error("✘ Static GTFS is missing stops.txt or trips.txt.");
			return undefined;
		}

		const { stopNames, stopCoordinates } = buildStops(stopsFile);
		const trips = buildTrips(tripsFile);
		const { routeNames, routeAgencies } = build("routes.txt", buildRoutes);
		const calendars = build("calendar.txt", buildCalendar);
		const calendarExceptions = build("calendar_dates.txt", buildCalendarDates);
		// Seules comptent les courses que `trips.txt` décrit.
		const times = build("stop_times.txt", (csv) => readStopTimes(csv, (tripId) => trips.has(tripId)));
		const { layouts, layoutIndexes } = buildLayouts(times);

		const packed = { trips: packTrips(trips, times, layoutIndexes), layouts: packLayouts(layouts) };

		console.log(
			`✓ Loaded ${stopNames.size} stops, ${routeNames.size} routes, ${times.tripIds.length} trip schedules on ${layouts.length} layouts from GTFS in ${Math.round(performance.now() - startedAt)}ms.`,
		);
		return {
			data: { routeNames, routeAgencies, calendars, calendarExceptions, stopNames, stopCoordinates },
			packed,
			signature,
		};
	} catch (cause) {
		console.error("✘ Failed to load static GTFS!", cause);
		return undefined;
	}
}

/**
 * Les noms et les coordonnées des quais. Les autres types de lieux — stations, entrées, nœuds, zones
 * d'embarquement — ne se desservent pas : ils sont écartés.
 */
function buildStops(csv: Uint8Array): { stopNames: Map<string, string>; stopCoordinates: Map<string, Coordinates> } {
	const stopNames = new Map<string, string>();
	const stopCoordinates = new Map<string, Coordinates>();
	const rows = parseCsv(csv);
	const header = rows.next().value;
	if (!header) return { stopNames, stopCoordinates };

	const idCol = header.indexOf("stop_id");
	const nameCol = header.indexOf("stop_name");
	const latitudeCol = header.indexOf("stop_lat");
	const longitudeCol = header.indexOf("stop_lon");
	const locationTypeCol = header.indexOf("location_type");
	if (idCol === -1 || nameCol === -1) return { stopNames, stopCoordinates };

	for (const row of rows) {
		const stopId = row[idCol];
		const stopName = row[nameCol];
		if (!stopId || !stopName) continue;

		const locationType = locationTypeCol === -1 ? "" : (row[locationTypeCol] ?? "");
		if (locationType !== "" && locationType !== "0") continue;
		stopNames.set(stopId, stopName);

		const latitude = latitudeCol === -1 ? Number.NaN : Number.parseFloat(row[latitudeCol] ?? "");
		const longitude = longitudeCol === -1 ? Number.NaN : Number.parseFloat(row[longitudeCol] ?? "");
		if (!Number.isNaN(latitude) && !Number.isNaN(longitude)) stopCoordinates.set(stopId, { latitude, longitude });
	}

	return { stopNames, stopCoordinates };
}

/** Le nom commercial et l'agence de chaque ligne. */
function buildRoutes(csv: Uint8Array): { routeNames: Map<string, string>; routeAgencies: Map<string, string> } {
	const routeNames = new Map<string, string>();
	const routeAgencies = new Map<string, string>();
	const rows = parseCsv(csv);
	const header = rows.next().value;
	if (!header) return { routeNames, routeAgencies };

	const idCol = header.indexOf("route_id");
	const nameCol = header.indexOf("route_short_name");
	const agencyCol = header.indexOf("agency_id");
	if (idCol === -1 || nameCol === -1) return { routeNames, routeAgencies };

	for (const row of rows) {
		const routeId = row[idCol];
		if (!routeId) continue;
		const name = row[nameCol]?.trim();
		if (name) routeNames.set(routeId, name);
		const agencyId = agencyCol === -1 ? "" : row[agencyCol];
		if (agencyId) routeAgencies.set(routeId, agencyId);
	}
	return { routeNames, routeAgencies };
}

function buildTrips(csv: Uint8Array): Map<string, TripMeta> {
	const trips = new Map<string, TripMeta>();
	const rows = parseCsv(csv);
	const header = rows.next().value;
	if (!header) return trips;

	const routeCol = header.indexOf("route_id");
	const tripCol = header.indexOf("trip_id");
	const directionCol = header.indexOf("direction_id");
	const serviceCol = header.indexOf("service_id");
	if (routeCol === -1 || tripCol === -1 || directionCol === -1) return trips;

	for (const row of rows) {
		const routeId = row[routeCol];
		const tripId = row[tripCol];
		const directionId = Number.parseInt(row[directionCol] ?? "", 10);
		if (!routeId || !tripId || Number.isNaN(directionId)) continue;

		trips.set(tripId, { routeId, directionId, serviceId: serviceCol === -1 ? "" : (row[serviceCol] ?? "") });
	}
	return trips;
}

/** Colonnes des jours de `calendar.txt`, du lundi au dimanche — l'ordre de {@link ServiceCalendar.weekdays}. */
const DAY_COLUMNS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

/**
 * Calendriers hebdomadaires de `calendar.txt`. Un fichier qui ne déclare pas toutes ses colonnes de
 * jours est ignoré en bloc : un service dont on ne saurait pas quels jours il dessert ferait circuler
 * des courses n'importe quand.
 */
function buildCalendar(csv: Uint8Array): Map<string, ServiceCalendar> {
	const calendars = new Map<string, ServiceCalendar>();

	const rows = parseCsv(csv);
	const header = rows.next().value;
	if (!header) return calendars;

	const idCol = header.indexOf("service_id");
	const startCol = header.indexOf("start_date");
	const endCol = header.indexOf("end_date");
	const dayCols = DAY_COLUMNS.map((day) => header.indexOf(day));
	if (idCol === -1 || dayCols.some((col) => col === -1)) return calendars;

	for (const row of rows) {
		const serviceId = row[idCol];
		if (!serviceId) continue;

		calendars.set(serviceId, {
			weekdays: dayCols.map((col) => row[col] === "1"),
			startDate: startCol === -1 ? "" : (row[startCol] ?? ""),
			endDate: endCol === -1 ? "" : (row[endCol] ?? ""),
		});
	}

	return calendars;
}

/** Exceptions datées de `calendar_dates.txt`, indexées par service puis par date. */
function buildCalendarDates(csv: Uint8Array): Map<string, Map<string, number>> {
	const exceptions = new Map<string, Map<string, number>>();

	const rows = parseCsv(csv);
	const header = rows.next().value;
	if (!header) return exceptions;

	const idCol = header.indexOf("service_id");
	const dateCol = header.indexOf("date");
	const typeCol = header.indexOf("exception_type");
	if (idCol === -1 || dateCol === -1 || typeCol === -1) return exceptions;

	for (const row of rows) {
		const serviceId = row[idCol];
		const date = row[dateCol];
		const exceptionType = Number.parseInt(row[typeCol] ?? "", 10);
		if (!serviceId || !date || Number.isNaN(exceptionType)) continue;

		let dates = exceptions.get(serviceId);
		if (dates === undefined) {
			dates = new Map();
			exceptions.set(serviceId, dates);
		}
		dates.set(date, exceptionType);
	}

	return exceptions;
}

/**
 * Les parcours distincts de `stop_times.txt` — la suite d'arrêts d'une course et leurs `stop_sequence`,
 * tout son horaire sauf ses heures —, et le rang de celui que suit chaque course : des dizaines d'entre
 * elles partagent le même.
 */
function buildLayouts(times: StopTimes): { layouts: StopLayout[]; layoutIndexes: number[] } {
	const layouts: StopLayout[] = [];
	const layoutIndexes: number[] = [];
	// Parcours déjà rencontrés, par empreinte : leur rang, et la première course qui les suit.
	const known = new Map<number, { rank: number; trip: number }[]>();

	for (const trip of times.tripIds.keys()) {
		const hash = layoutHash(times, trip);
		let candidates = known.get(hash);
		if (candidates === undefined) {
			candidates = [];
			known.set(hash, candidates);
		}

		let layout = candidates.find((candidate) => sameLayout(times, candidate.trip, trip));
		if (layout === undefined) {
			const from = times.starts[trip];
			const to = times.starts[trip + 1];
			const stopIds = Array.from(times.stops.subarray(from, to), (stop) => times.stopIds[stop] as string);
			const stopSequences = Array.from(times.stopSequences.subarray(from, to));
			layout = { rank: layouts.push({ stopIds, stopSequences }) - 1, trip };
			candidates.push(layout);
		}
		layoutIndexes.push(layout.rank);
	}

	return { layouts, layoutIndexes };
}

/** Une empreinte du parcours de la course, à confirmer par {@link sameLayout}. */
function layoutHash({ starts, stops, stopSequences }: StopTimes, trip: number): number {
	let hash = 0;
	for (let row = starts[trip] as number; row < (starts[trip + 1] as number); row += 1) {
		hash = Math.imul(hash, 31) + (stops[row] as number);
		hash = (Math.imul(hash, 31) + (stopSequences[row] as number)) | 0;
	}
	return hash;
}

/** Deux courses desservent-elles les mêmes quais, aux mêmes rangs ? */
function sameLayout({ starts, stops, stopSequences }: StopTimes, tripA: number, tripB: number): boolean {
	const startA = starts[tripA] as number;
	const startB = starts[tripB] as number;
	const length = (starts[tripA + 1] as number) - startA;
	if ((starts[tripB + 1] as number) - startB !== length) return false;

	for (let index = 0; index < length; index += 1) {
		const a = startA + index;
		const b = startB + index;
		if (stops[a] !== stops[b] || stopSequences[a] !== stopSequences[b]) return false;
	}
	return true;
}
