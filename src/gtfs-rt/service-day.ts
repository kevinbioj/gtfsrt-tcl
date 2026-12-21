import { SERVICE_ADDED, SERVICE_REMOVED, type StaticGtfs } from "./use-static-gtfs.js";

const TIME_ZONE = "Europe/Paris";

/** Une journée de service : sa date au format GTFS, son minuit, et les services qui y circulent. */
export type ServiceDay = { date: string; midnight: number; services: Set<string> };

/** La journée de service d'une date donnée. */
export function serviceDay(gtfs: StaticGtfs, plainDate: Temporal.PlainDate): ServiceDay {
	const day = plainDate.toZonedDateTime(TIME_ZONE);
	const date = plainDate.toString().replaceAll("-", "");
	return {
		date,
		midnight: Math.floor(day.epochMilliseconds / 1000),
		services: activeServices(gtfs, day.dayOfWeek, date),
	};
}

/**
 * Services actifs une journée donnée : le calendrier hebdomadaire d'abord, que les exceptions datées
 * viennent ensuite amender. Le GTFS du réseau ne publie pas `calendar.txt` et énumère chaque journée
 * de chaque service en ajout : tout y vient alors des seules exceptions.
 */
function activeServices(gtfs: StaticGtfs, dayOfWeek: number, date: string): Set<string> {
	const services = new Set<string>();

	for (const [serviceId, calendar] of gtfs.calendars) {
		// `dayOfWeek` numérote la semaine à partir de 1 pour le lundi, comme les colonnes du GTFS.
		if (calendar.weekdays[dayOfWeek - 1] !== true) continue;
		if (calendar.startDate && date < calendar.startDate) continue;
		if (calendar.endDate && date > calendar.endDate) continue;
		services.add(serviceId);
	}

	for (const [serviceId, exceptions] of gtfs.calendarExceptions) {
		const exceptionType = exceptions.get(date);
		if (exceptionType === SERVICE_ADDED) services.add(serviceId);
		else if (exceptionType === SERVICE_REMOVED) services.delete(serviceId);
	}

	return services;
}
