import type GtfsRealtime from "gtfs-realtime-bindings";

import { routesNamed, type Trip } from "../gtfs/gtfs.js";
import { type ServiceDay, serviceDay, today } from "../gtfs/service-day.js";
import { type PysaeGroup, tclLineNames } from "./groups.js";
import { type GtfsPair, type MatchedSegment, matchCourse } from "./match-course.js";

type TripDescriptor = GtfsRealtime.transit_realtime.ITripDescriptor;

/** Une course Pysae rapportée au GTFS de TCL : sa journée de service, et ce qui la couvre chez TCL. */
export type ResolvedTrip = {
	date: string;
	midnight: number;
	pysaeTrip: Trip | undefined;
	segments: MatchedSegment[];
};

export type TripResolver = ReturnType<typeof createTripResolver>;

/**
 * Retrouve dans le GTFS de TCL les courses d'un groupe Pysae. Chaque course n'est cherchée qu'une fois
 * par journée ; le résultat ne vaut que pour ces deux GTFS.
 */
export function createTripResolver(group: PysaeGroup, pair: GtfsPair) {
	const { pysae, tcl } = pair;
	const days = new Map<string, ServiceDay & { trips: Map<string, ResolvedTrip> }>();

	function tclRoutesOf(pysaeRouteId: string | null | undefined): string[] {
		if (!pysaeRouteId) return [];
		const name = pysae.routes.get(pysaeRouteId)?.name ?? pysaeRouteId;
		return tclLineNames(group, name).flatMap((tclName) => routesNamed(tcl, tclName));
	}

	function findSegments(tripId: string, trip: Trip | undefined, services: ReadonlySet<string>): MatchedSegment[] {
		if (trip === undefined) return [];
		const candidates = tclRoutesOf(trip.routeId).flatMap((routeId) =>
			[...tcl.trips].filter(([, candidate]) => candidate.routeId === routeId && services.has(candidate.serviceId)),
		);
		return matchCourse(pair, trip.stops, candidates, tripId);
	}

	return {
		pair,
		tclRoutesOf,

		resolve(descriptor: TripDescriptor | null | undefined): ResolvedTrip | undefined {
			const tripId = descriptor?.tripId;
			if (!tripId) return undefined;

			const date = serviceDateOf(descriptor);
			const day = days.get(date) ?? { ...serviceDay(tcl, date), trips: new Map<string, ResolvedTrip>() };
			days.set(date, day);

			let resolved = day.trips.get(tripId);
			if (resolved === undefined) {
				const pysaeTrip = pysae.trips.get(tripId);
				const segments = findSegments(tripId, pysaeTrip, day.services);
				if (segments.length === 0)
					console.warn(`⚠ Pysae ${group.name}: trip ${tripId} (${date}) not found in the TCL GTFS.`);
				resolved = { date, midnight: day.midnight, pysaeTrip, segments };
				day.trips.set(tripId, resolved);
			}
			return resolved;
		},

		/** Oublie les journées que ne cite plus aucune de ces courses. */
		keepDaysOf(descriptors: readonly (TripDescriptor | null | undefined)[]) {
			const dates = new Set(descriptors.map(serviceDateOf));
			for (const date of days.keys()) if (!dates.has(date)) days.delete(date);
		},
	};
}

/** Pysae date ses courses ; faute de quoi, c'est la journée en cours. */
function serviceDateOf(descriptor: TripDescriptor | null | undefined): string {
	const date = descriptor?.startDate;
	return date && /^\d{8}$/.test(date) ? date : today();
}
