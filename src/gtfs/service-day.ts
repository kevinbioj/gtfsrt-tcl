import type { Gtfs } from "./gtfs.js";

const TIME_ZONE = "Europe/Paris";

/** Valeurs d'`exception_type` dans `calendar_dates.txt`. */
const SERVICE_ADDED = 1;
const SERVICE_REMOVED = 2;

/** Une journée de service : son minuit, en secondes epoch, et les services qui y circulent. */
export type ServiceDay = { midnight: number; services: Set<string> };

/** La date du jour, au format `AAAAMMJJ` du GTFS. */
export function today(): string {
	return Temporal.Now.plainDateISO(TIME_ZONE).toString().replaceAll("-", "");
}

/** La journée de service d'une date `AAAAMMJJ`. */
export function serviceDay(gtfs: Gtfs, date: string): ServiceDay {
	const day = Temporal.PlainDate.from(date).toZonedDateTime(TIME_ZONE);
	return {
		midnight: Math.floor(day.epochMilliseconds / 1000),
		services: activeServices(gtfs, day.dayOfWeek, date),
	};
}

function activeServices(gtfs: Gtfs, dayOfWeek: number, date: string): Set<string> {
	const services = new Set<string>();

	for (const [serviceId, calendar] of gtfs.calendars) {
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
