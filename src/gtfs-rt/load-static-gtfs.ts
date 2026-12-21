import { createHash } from "node:crypto";

import { type Coordinates, Polyline, projectOnShape } from "../utils/geometry.js";
import {
	CsvScanner,
	groupRows,
	inOrder,
	parseCsv,
	readArchiveFile,
	readStopTimes,
	type StopTimes,
} from "./gtfs-files.js";
import {
	type LoadedSchedules,
	type PackedTables,
	packLayouts,
	packShapes,
	packTrips,
	type StopLayout,
} from "./packed-tables.js";
import {
	type LoadedGtfs,
	normalizeStopName,
	type OrderedStop,
	type RouteColors,
	type RouteDirection,
	type RoutePattern,
	type ServiceCalendar,
	type Station,
	type StopBounds,
	signatureOf,
	type TripMeta,
} from "./use-static-gtfs.js";

/**
 * Télécharge et lit le GTFS statique. `undefined` en cas d'échec — l'appelant garde alors le GTFS
 * qu'il a déjà. Destiné au worker de chargement : la lecture tient la boucle d'événements plusieurs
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

		const agencies = build("agency.txt", buildAgencies);
		const { idToName, coordinates, stations, zones, bounds } = buildStops(stopsFile);
		const { routeDirections, tripMeta, serviceTrips } = buildTrips(tripsFile);
		const {
			names: routeNames,
			longNames: routeLongNames,
			colors: routeColors,
			sortOrders: routeSortOrders,
			agencies: routeAgencies,
		} = build("routes.txt", buildRoutes);
		const areasFile = readArchiveFile(archive, "areas.txt");
		const fareAreas = areasFile === undefined ? zoneAreas(zones) : buildFareAreas(areasFile);
		const calendars = build("calendar.txt", buildCalendar);
		const calendarExceptions = build("calendar_dates.txt", buildCalendarDates);
		const { shapes, scales } = build("shapes.txt", buildShapes);
		const { routeStopSequences, routePatterns, schedules, layouts, projectedStops } = build("stop_times.txt", (csv) =>
			buildSequences(csv, tripMeta, idToName, shapes, scales, coordinates),
		);

		if (projectedStops > 0) {
			console.warn(`⚠ ${projectedStops} stop distances projected onto shapes (missing shape_dist_traveled).`);
		}

		const packed = {
			trips: packTrips(tripMeta, serviceTrips, schedules),
			layouts: packLayouts(layouts),
			shapes: packShapes(shapes),
		};

		console.log(
			`✓ Loaded ${idToName.size} stops, ${stations.size} stations, ${routeDirections.size} routes, ${schedules.tripIds.length} trip schedules on ${layouts.length} layouts, ${shapes.size} shapes, ${serviceTrips.size} services from GTFS in ${Math.round(performance.now() - startedAt)}ms.`,
		);
		return {
			data: {
				routeDirections,
				routeStopSequences,
				routePatterns,
				routeNames,
				routeLongNames,
				routeColors,
				routeSortOrders,
				routeAgencies,
				agencies,
				calendars,
				calendarExceptions,
				stopNames: idToName,
				stopCoordinates: coordinates,
				stopBounds: bounds,
				fareAreas,
				stations,
			},
			packed,
			signature,
		};
	} catch (cause) {
		console.error("✘ Failed to load static GTFS!", cause);
		return undefined;
	}
}

function buildAgencies(csv: Uint8Array): Map<string, string> {
	const agencies = new Map<string, string>();
	const rows = parseCsv(csv);
	const header = rows.next().value;
	if (!header) return agencies;

	const idCol = header.indexOf("agency_id");
	const nameCol = header.indexOf("agency_name");
	for (const row of rows) {
		// Un GTFS à une seule agence peut taire son identifiant : il ne désigne alors rien.
		const agencyId = idCol === -1 ? "" : (row[idCol] ?? "");
		if (!agencyId) continue;
		agencies.set(agencyId, (nameCol === -1 ? "" : row[nameCol]?.trim()) || agencyId);
	}
	return agencies;
}

/**
 * Les quais, leurs noms et leurs coordonnées, et à part les stations (`location_type` = 1). Les
 * autres types de lieux — entrées, nœuds, zones d'embarquement — ne se desservent pas : ils sont
 * écartés. Au passage, les zones tarifaires que portent les quais, et leur enveloppe.
 */
function buildStops(csv: Uint8Array): {
	idToName: Map<string, string>;
	coordinates: Map<string, Coordinates>;
	stations: Map<string, Station>;
	zones: Set<string>;
	bounds: StopBounds | null;
} {
	const idToName = new Map<string, string>();
	const coordinates = new Map<string, Coordinates>();
	const stations = new Map<string, Station>();
	const zones = new Set<string>();
	let bounds: StopBounds | null = null;
	const rows = parseCsv(csv);
	const header = rows.next().value;
	if (!header) return { idToName, coordinates, stations, zones, bounds };

	const idCol = header.indexOf("stop_id");
	const nameCol = header.indexOf("stop_name");
	const latitudeCol = header.indexOf("stop_lat");
	const longitudeCol = header.indexOf("stop_lon");
	const locationTypeCol = header.indexOf("location_type");
	const zoneCol = header.indexOf("zone_id");
	if (idCol === -1 || nameCol === -1) return { idToName, coordinates, stations, zones, bounds };

	for (const row of rows) {
		const stopId = row[idCol];
		const stopName = row[nameCol];
		if (!stopId || !stopName) continue;

		const latitude = latitudeCol === -1 ? Number.NaN : Number.parseFloat(row[latitudeCol] ?? "");
		const longitude = longitudeCol === -1 ? Number.NaN : Number.parseFloat(row[longitudeCol] ?? "");
		const position = Number.isNaN(latitude) || Number.isNaN(longitude) ? null : { latitude, longitude };

		const locationType = locationTypeCol === -1 ? "" : (row[locationTypeCol] ?? "");
		if (locationType === "1") {
			stations.set(stopId, { name: stopName, coordinates: position });
			continue;
		}
		if (locationType !== "" && locationType !== "0") continue;

		idToName.set(stopId, stopName);
		const zone = zoneCol === -1 ? "" : (row[zoneCol]?.trim() ?? "");
		if (zone) zones.add(zone);
		if (position === null) continue;

		coordinates.set(stopId, position);
		bounds =
			bounds === null
				? { minLatitude: latitude, maxLatitude: latitude, minLongitude: longitude, maxLongitude: longitude }
				: {
						minLatitude: Math.min(bounds.minLatitude, latitude),
						maxLatitude: Math.max(bounds.maxLatitude, latitude),
						minLongitude: Math.min(bounds.minLongitude, longitude),
						maxLongitude: Math.max(bounds.maxLongitude, longitude),
					};
	}

	return { idToName, coordinates, stations, zones, bounds };
}

/**
 * Les zones tarifaires, faute d'`areas.txt` : les `zone_id` des quais, nommés d'après eux — « 1 »
 * devient « Zone 1 », un libellé déjà parlant reste tel quel.
 */
function zoneAreas(zones: ReadonlySet<string>): Map<string, string> {
	return new Map(
		[...zones]
			.sort((a, b) => a.localeCompare(b, "fr", { numeric: true }))
			.map((zone) => [zone, /^\d+$/.test(zone) ? `Zone ${zone}` : zone]),
	);
}

/**
 * Le nom, les couleurs, le rang et l'agence de chaque ligne. Une ligne sans `route_color` n'a pas de
 * couleurs — son texte est noir par défaut quand elle en a —, une ligne sans `route_sort_order` pas de rang.
 */
function buildRoutes(csv: Uint8Array): {
	names: Map<string, string>;
	longNames: Map<string, string>;
	colors: Map<string, RouteColors>;
	sortOrders: Map<string, number>;
	agencies: Map<string, string>;
} {
	const names = new Map<string, string>();
	const longNames = new Map<string, string>();
	const colors = new Map<string, RouteColors>();
	const sortOrders = new Map<string, number>();
	const agencies = new Map<string, string>();
	const rows = parseCsv(csv);
	const header = rows.next().value;
	if (!header) return { names, longNames, colors, sortOrders, agencies };

	const idCol = header.indexOf("route_id");
	const agencyCol = header.indexOf("agency_id");
	const nameCol = header.indexOf("route_short_name");
	const longNameCol = header.indexOf("route_long_name");
	const colorCol = header.indexOf("route_color");
	const textCol = header.indexOf("route_text_color");
	const orderCol = header.indexOf("route_sort_order");
	const typeCol = header.indexOf("route_type");
	if (idCol === -1) return { names, longNames, colors, sortOrders, agencies };
	const types = new Map<string, string>();

	const hex = (value: string | undefined) => (value && /^[0-9a-f]{6}$/i.test(value.trim()) ? `#${value.trim()}` : null);
	for (const row of rows) {
		const routeId = row[idCol];
		if (!routeId) continue;
		const name = nameCol === -1 ? "" : (row[nameCol]?.trim() ?? "");
		if (name) names.set(routeId, name);
		const longName = longNameCol === -1 ? "" : (row[longNameCol]?.trim() ?? "");
		if (longName) longNames.set(routeId, longName);
		const agencyId = agencyCol === -1 ? "" : (row[agencyCol] ?? "");
		if (agencyId) agencies.set(routeId, agencyId);
		const color = colorCol === -1 ? null : hex(row[colorCol]);
		if (color) colors.set(routeId, { color, textColor: hex(textCol === -1 ? undefined : row[textCol]) ?? "#000000" });
		const order = orderCol === -1 ? "" : (row[orderCol]?.trim() ?? "");
		if (/^\d+$/.test(order)) sortOrders.set(routeId, Number(order));
		types.set(routeId, typeCol === -1 ? "" : (row[typeCol]?.trim() ?? ""));
	}

	// Le GTFS de TCL ne déclare aucun rang : on en déduit un du mode de chaque ligne, puis de son nom.
	if (sortOrders.size === 0) {
		const ranked = [...types].sort(
			([a, typeA], [b, typeB]) =>
				modeRank(typeA, names.get(a) ?? a) - modeRank(typeB, names.get(b) ?? b) ||
				(names.get(a) ?? a).localeCompare(names.get(b) ?? b, "fr", { numeric: true }),
		);
		ranked.forEach(([routeId], rank) => {
			sortOrders.set(routeId, rank);
		});
	}

	return { names, longNames, colors, sortOrders, agencies };
}

/**
 * Le rang d'un mode, dans l'ordre où TCL présente son réseau : métro, funiculaires, tramways,
 * express, lignes Chrono (« C1 »), bus, navette fluviale, puis les lignes de soirée, de nuit, de
 * substitution et scolaires.
 */
function modeRank(routeType: string, name: string): number {
	switch (routeType) {
		case "1":
			return 0;
		case "7":
			return 1;
		case "0":
			return 2;
		case "702":
			return 3;
		case "3":
		case "11":
			return /^C\d/.test(name) ? 4 : 5;
		case "4":
			return 6;
		case "705":
			return 7;
		case "711":
			return 8;
		case "714":
			return 9;
		case "713":
			return 11;
		default:
			return 10;
	}
}

/** Les zones tarifaires et leur libellé. Une zone sans `area_name` est nommée par son identifiant. */
function buildFareAreas(csv: Uint8Array): Map<string, string> {
	const areas = new Map<string, string>();
	const rows = parseCsv(csv);
	const header = rows.next().value;
	if (!header) return areas;

	const idCol = header.indexOf("area_id");
	const nameCol = header.indexOf("area_name");
	if (idCol === -1) return areas;

	for (const row of rows) {
		const areaId = row[idCol];
		if (!areaId) continue;
		const name = nameCol === -1 ? "" : (row[nameCol]?.trim() ?? "");
		areas.set(areaId, name || areaId);
	}

	return areas;
}

function buildTrips(csv: Uint8Array): {
	routeDirections: Map<string, RouteDirection[]>;
	tripMeta: Map<string, TripMeta>;
	serviceTrips: Map<string, string[]>;
} {
	const tripMeta = new Map<string, TripMeta>();
	const serviceTrips = new Map<string, string[]>();
	const rows = parseCsv(csv);
	const header = rows.next().value;
	if (!header) return { routeDirections: new Map(), tripMeta, serviceTrips };

	const routeCol = header.indexOf("route_id");
	const tripCol = header.indexOf("trip_id");
	const headsignCol = header.indexOf("trip_headsign");
	const directionCol = header.indexOf("direction_id");
	const shapeCol = header.indexOf("shape_id");
	const serviceCol = header.indexOf("service_id");
	if (routeCol === -1 || directionCol === -1) return { routeDirections: new Map(), tripMeta, serviceTrips };

	// routeId → directionId → set de headsigns
	const grouped = new Map<string, Map<number, Set<string>>>();

	for (const row of rows) {
		const routeId = row[routeCol];
		if (!routeId) continue;

		const directionId = Number.parseInt(row[directionCol] ?? "", 10);
		if (Number.isNaN(directionId)) continue;

		const tripId = tripCol === -1 ? "" : (row[tripCol] ?? "");
		const headsign = headsignCol === -1 ? "" : (row[headsignCol] ?? "");
		const shapeId = shapeCol === -1 ? "" : (row[shapeCol] ?? "");
		const serviceId = serviceCol === -1 ? "" : (row[serviceCol] ?? "");
		if (tripId) {
			tripMeta.set(tripId, { routeId, directionId, headsign, shapeId, serviceId });
			if (serviceId) {
				let trips = serviceTrips.get(serviceId);
				if (trips === undefined) {
					trips = [];
					serviceTrips.set(serviceId, trips);
				}
				trips.push(tripId);
			}
		}

		let directions = grouped.get(routeId);
		if (directions === undefined) {
			directions = new Map();
			grouped.set(routeId, directions);
		}

		let headsigns = directions.get(directionId);
		if (headsigns === undefined) {
			headsigns = new Set();
			directions.set(directionId, headsigns);
		}
		if (headsign) headsigns.add(headsign);
	}

	const routeDirections = new Map<string, RouteDirection[]>();
	for (const [routeId, directions] of grouped) {
		routeDirections.set(
			routeId,
			[...directions.entries()]
				.sort(([a], [b]) => a - b)
				.map(([directionId, headsigns]) => ({ directionId, headsigns: [...headsigns] })),
		);
	}

	return { routeDirections, tripMeta, serviceTrips };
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
 * À partir de shapes.txt, construit les tracés des courses et, pour chacun, le facteur qui ramène
 * les `shape_dist_traveled` du GTFS à nos kilomètres.
 *
 * L'abscisse curviligne de chaque point est **recalculée** plutôt que reprise : le GTFS ne spécifie
 * pas l'unité de `shape_dist_traveled` (des mètres chez TCL). Le rapport entre la longueur déclarée
 * du tracé et celle qu'on vient de mesurer donne cette unité, et le même facteur remet ensuite à
 * l'échelle les abscisses des arrêts (cf. {@link buildSequences}). `NaN` lorsque le tracé n'en
 * déclare aucune.
 */
function buildShapes(csv: Uint8Array): { shapes: Map<string, Polyline>; scales: Map<string, number> } {
	const shapes = new Map<string, Polyline>();
	const scales = new Map<string, number>();

	const rows = new CsvScanner(csv);
	const { header } = rows;
	const idCol = header.indexOf("shape_id");
	const latitudeCol = header.indexOf("shape_pt_lat");
	const longitudeCol = header.indexOf("shape_pt_lon");
	const seqCol = header.indexOf("shape_pt_sequence");
	const distCol = header.indexOf("shape_dist_traveled");
	if (idCol === -1 || latitudeCol === -1 || longitudeCol === -1 || seqCol === -1) return { shapes, scales };

	const capacity = rows.remainingLines();
	const ranks = new Uint32Array(capacity);
	const sequences = new Int32Array(capacity);
	const latitudes = new Float64Array(capacity);
	const longitudes = new Float64Array(capacity);
	const declared = new Float64Array(capacity);
	const shapeRanks = new Map<string, number>();
	let count = 0;

	while (rows.next()) {
		const shapeId = rows.text(idCol);
		if (!shapeId) continue;

		const latitude = rows.decimal(latitudeCol);
		const longitude = rows.decimal(longitudeCol);
		const sequence = rows.integer(seqCol);
		if (Number.isNaN(latitude) || Number.isNaN(longitude) || Number.isNaN(sequence)) continue;

		let rank = shapeRanks.get(shapeId);
		if (rank === undefined) {
			rank = shapeRanks.size;
			shapeRanks.set(shapeId, rank);
		}
		ranks[count] = rank;
		sequences[count] = sequence;
		latitudes[count] = latitude;
		longitudes[count] = longitude;
		declared[count] = rows.decimal(distCol);
		count += 1;
	}

	const { starts, order } = groupRows(ranks.subarray(0, count), sequences, shapeRanks.size);
	for (const [shapeId, rank] of shapeRanks) {
		const points = order.subarray(starts[rank], starts[rank + 1]);
		// Un point seul ne fait pas un segment : rien à y projeter.
		if (points.length < 2) continue;

		const shape = Polyline.through(
			inOrder(latitudes, points, new Float64Array(points.length)),
			inOrder(longitudes, points, new Float64Array(points.length)),
		);
		shapes.set(shapeId, shape);

		const length = declared[points.at(-1) as number] as number;
		scales.set(shapeId, Number.isFinite(length) && length > 0 ? shape.extent / length : Number.NaN);
	}

	return { shapes, scales };
}

/**
 * À partir de stop_times, construit :
 *  - `routeStopSequences` : par (routeId, directionId), les itinéraires distincts empruntés ;
 *  - `routePatterns` : les tracés empruntés, services partiels compris — une déviation peut ne viser
 *    que certains d'entre eux ;
 *  - `layouts` : les parcours, c'est-à-dire tout l'horaire d'une course sauf ses heures — ses arrêts,
 *    leurs `stop_sequence`, leurs abscisses, et le tracé emprunté qui en découle ;
 *  - `schedules` : le parcours et les heures de chaque course, départ du premier arrêt et arrivée au
 *    dernier compris — les deux ensemble disent quelles courses circulent à un instant donné.
 *
 * Chaque arrêt y reçoit son abscisse curviligne sur la shape de la course, remise à l'échelle de nos
 * kilomètres par le facteur qu'a déduit {@link buildShapes}. `projectedStops` compte les arrêts pour
 * lesquels il a fallu se rabattre sur une projection des coordonnées, faute d'abscisse déclarée.
 */
function buildSequences(
	csv: Uint8Array,
	tripMeta: Map<string, TripMeta>,
	idToName: Map<string, string>,
	shapes: Map<string, Polyline>,
	scales: Map<string, number>,
	stopCoordinates: Map<string, Coordinates>,
): {
	routeStopSequences: Map<string, Map<number, OrderedStop[][]>>;
	routePatterns: Map<string, Map<number, RoutePattern[]>>;
	schedules: LoadedSchedules;
	layouts: StopLayout[];
	projectedStops: number;
} {
	const routeStopSequences = new Map<string, Map<number, OrderedStop[][]>>();
	const routePatterns = new Map<string, Map<number, RoutePattern[]>>();
	const layouts: StopLayout[] = [];
	const layoutIndexes: number[] = [];
	let projectedStops = 0;

	// Seules comptent les courses que `trips.txt` décrit.
	const times = readStopTimes(csv, (tripId) => tripMeta.has(tripId));
	const schedules = {
		tripIds: times.tripIds,
		layoutIndexes,
		starts: times.starts,
		stopArrivals: times.arrivals,
		departures: times.tripDepartures,
		arrivals: times.tripArrivals,
	};

	// Itinéraires distincts de chaque (route, sens), dédupliqués par suite de quais : ce sont les
	// tracés empruntés, que l'on compte au passage.
	const patterns = new Map<string, Map<string, RoutePattern>>();
	// Un même quai revient sur toutes les courses d'une shape : sa projection ne se calcule qu'une fois.
	const projected = new Map<string, number>();
	// Parcours déjà rencontrés, par empreinte : des dizaines de courses suivent chacun d'eux.
	const known = new Map<string, Layout[]>();
	// Un même arrêt revient sur bien des tracés : tous partagent sa description.
	const orderedStops = new Map<string, OrderedStop>();
	const orderedStop = (stopId: string): OrderedStop => {
		let stop = orderedStops.get(stopId);
		if (stop === undefined) {
			stop = { stopId, name: normalizeStopName(idToName.get(stopId) ?? "") };
			orderedStops.set(stopId, stop);
		}
		return stop;
	};

	for (const [trip, tripId] of times.tripIds.entries()) {
		const meta = tripMeta.get(tripId) as TripMeta;
		const fingerprint = `${meta.shapeId}|${layoutHash(times, trip)}`;
		let candidates = known.get(fingerprint);
		if (candidates === undefined) {
			candidates = [];
			known.set(fingerprint, candidates);
		}
		let layout = candidates.find((candidate) => sameLayout(times, candidate.trip, trip));
		if (layout === undefined) {
			const built = buildLayout(times, trip, meta.shapeId, shapes, scales, stopCoordinates, projected);
			layout = { trip, rank: layouts.push(built.stops) - 1, ...built };
			candidates.push(layout);
		}

		layoutIndexes.push(layout.rank);
		projectedStops += layout.projectedStops;

		const { stopIds, patternId } = layout.stops;
		const key = `${meta.routeId}\u0000${meta.directionId}`;
		let routePattern = patterns.get(key);
		if (routePattern === undefined) {
			routePattern = new Map();
			patterns.set(key, routePattern);
		}

		const pattern = routePattern.get(patternId);
		if (pattern !== undefined) {
			pattern.tripCount += 1;
			continue;
		}

		routePattern.set(patternId, {
			patternId,
			shapeId: meta.shapeId,
			stops: stopIds.map(orderedStop),
			tripCount: 1,
		});
	}

	for (const [key, variants] of patterns) {
		const [routeId, direction] = key.split("\u0000") as [string, string];
		const directionId = Number.parseInt(direction, 10);
		if (Number.isNaN(directionId)) continue;

		const list = [...variants.values()].sort((a, b) => b.stops.length - a.stops.length || b.tripCount - a.tripCount);

		let sequences = routeStopSequences.get(routeId);
		if (sequences === undefined) {
			sequences = new Map();
			routeStopSequences.set(routeId, sequences);
		}
		sequences.set(directionId, maximalVariants(list.map((pattern) => pattern.stops)));

		let directions = routePatterns.get(routeId);
		if (directions === undefined) {
			directions = new Map();
			routePatterns.set(routeId, directions);
		}
		directions.set(directionId, list);
	}

	return { routeStopSequences, routePatterns, schedules, layouts, projectedStops };
}

/** Un parcours rencontré : son rang, la première course qui le suit, et ce que toutes en partagent. */
type Layout = { trip: number; rank: number; stops: StopLayout; projectedStops: number };

/** Une empreinte du parcours de la course, à confirmer par {@link sameLayout}. */
function layoutHash({ starts, stops, stopSequences }: StopTimes, trip: number): number {
	let hash = 0;
	for (let row = starts[trip] as number; row < (starts[trip + 1] as number); row += 1) {
		hash = Math.imul(hash, 31) + (stops[row] as number);
		hash = (Math.imul(hash, 31) + (stopSequences[row] as number)) | 0;
	}
	return hash;
}

/** Deux courses desservent-elles les mêmes quais, aux mêmes rangs et aux mêmes abscisses déclarées ? */
function sameLayout({ starts, stops, stopSequences, distances }: StopTimes, tripA: number, tripB: number): boolean {
	const startA = starts[tripA] as number;
	const startB = starts[tripB] as number;
	const length = (starts[tripA + 1] as number) - startA;
	if ((starts[tripB + 1] as number) - startB !== length) return false;

	for (let index = 0; index < length; index += 1) {
		const a = startA + index;
		const b = startB + index;
		if (stops[a] !== stops[b] || stopSequences[a] !== stopSequences[b]) return false;
		if (!Object.is(distances[a], distances[b])) return false;
	}
	return true;
}

/** Le parcours d'une course, ses abscisses remises à l'échelle de la shape qu'elle suit. */
function buildLayout(
	times: StopTimes,
	trip: number,
	shapeId: string,
	shapes: Map<string, Polyline>,
	scales: Map<string, number>,
	stopCoordinates: Map<string, Coordinates>,
	projected: Map<string, number>,
): Pick<Layout, "stops" | "projectedStops"> {
	const shape = shapes.get(shapeId);
	const scale = scales.get(shapeId) ?? Number.NaN;
	const stopIds: string[] = [];
	const stopSequences: number[] = [];
	const distances: number[] = [];
	let projectedStops = 0;

	for (let row = times.starts[trip] as number; row < (times.starts[trip + 1] as number); row += 1) {
		const stopId = times.stopIds[times.stops[row] as number] as string;
		const declared = times.distances[row] as number;
		stopIds.push(stopId);
		stopSequences.push(times.stopSequences[row] as number);
		if (Number.isFinite(scale) && Number.isFinite(declared)) {
			distances.push(declared * scale);
			continue;
		}

		const distance = shape === undefined ? Number.NaN : projectStop(shape, shapeId, stopId, stopCoordinates, projected);
		if (Number.isFinite(distance)) projectedStops += 1;
		distances.push(distance);
	}

	return { stops: { stopIds, stopSequences, distances, patternId: patternIdOf(stopIds) }, projectedStops };
}

/**
 * Abscisse d'un quai sur une shape, obtenue en y projetant ses coordonnées. Repli employé quand
 * stop_times.txt ne déclare pas d'abscisse exploitable : il est nettement moins sûr que la valeur
 * déclarée, un quai desservi deux fois par une shape à boucle s'y projetant indifféremment sur l'un
 * ou l'autre passage.
 */
function projectStop(
	shape: Polyline,
	shapeId: string,
	stopId: string,
	stopCoordinates: Map<string, Coordinates>,
	cache: Map<string, number>,
): number {
	const key = `${shapeId}|${stopId}`;
	const cached = cache.get(key);
	if (cached !== undefined) return cached;

	const coordinates = stopCoordinates.get(stopId);
	const distance =
		coordinates === undefined ? Number.NaN : (projectOnShape(shape, coordinates)?.distance ?? Number.NaN);

	cache.set(key, distance);
	return distance;
}

/**
 * L'identifiant d'un tracé emprunté : une empreinte de sa suite de quais. Elle ne dépend que des
 * arrêts, et survit donc à une régénération du GTFS qui ne les touche pas.
 */
function patternIdOf(stopIds: readonly string[]): string {
	return createHash("sha1").update(stopIds.join(">")).digest("hex").slice(0, 12);
}

/**
 * Ne garde que les itinéraires qui ne sont pas déjà contenus dans un plus long : un service partiel
 * n'apporte rien face au parcours complet de sa branche, alors que deux branches distinctes se
 * conservent l'une l'autre.
 */
function maximalVariants(list: OrderedStop[][]): OrderedStop[][] {
	const sorted = [...list].sort((a, b) => b.length - a.length);

	const kept: OrderedStop[][] = [];
	for (const variant of sorted) {
		if (!kept.some((candidate) => isSubsequence(variant, candidate))) kept.push(variant);
	}
	return kept;
}

/** Vrai si tous les quais de `needle` apparaissent dans `haystack`, dans le même ordre. */
function isSubsequence(needle: OrderedStop[], haystack: OrderedStop[]): boolean {
	let index = 0;
	for (const stop of haystack) {
		if (index < needle.length && (needle[index] as OrderedStop).stopId === stop.stopId) index += 1;
	}
	return index === needle.length;
}
