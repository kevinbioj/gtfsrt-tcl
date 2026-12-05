import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type GtfsRealtime from "gtfs-realtime-bindings";

import {
	HISTORY_DEVIATION_TOLERANCE,
	HISTORY_LIVE_WINDOW,
	HISTORY_OBSERVATION_SLACK,
	HISTORY_PASSAGE_GAP,
	HISTORY_PASSAGE_JUMP,
	HISTORY_WRITE_INTERVAL,
} from "../config.js";
import { voitureOf } from "../utils/voiture.js";
import { type ServiceDay, type ServiceRun, serviceDays, tripRun } from "./scheduled-trips.js";
import { courseKey, type StaticGtfs, type TripStop } from "./use-static-gtfs.js";

/**
 * Les journées de service que l'historique tient prévues d'avance : la veille, dont les courses
 * d'après minuit roulent encore, le jour, et le lendemain, dont les premières courses s'attendent
 * dès le soir.
 */
const PLANNED_DAYS = [-1, 0, 1] as const;

/**
 * Le schéma, dans l'ordre où il s'applique, comme celui des modifications (cf. `MIGRATIONS` de
 * `detours/store.ts`) : `PRAGMA user_version` retient où l'on en est. Il reprend d'un bloc celui de
 * TCAR, sans les courses non honorées que TCL ne constate pas.
 *
 * Rien n'y renvoie au GTFS chargé. Une course y est ce que le GTFS en disait quand on l'a inscrite —
 * ligne, sens, voiture, terminus, horaires —, et les noms de lignes et d'arrêts se gardent à part, au
 * dernier état connu : un GTFS qui renumérote ses courses, ses voitures ou ses quais, ou qui ne décrit
 * plus une journée passée, n'y change rien.
 */
const MIGRATIONS: readonly string[] = [
	`
	-- Une journée de service inscrite : son minuit, et le GTFS qui l'a planifiée en dernier (cf. plan).
	CREATE TABLE service_days (
		-- AAAAMMJJ, comme le GTFS.
		service_date TEXT    PRIMARY KEY,
		midnight     INTEGER NOT NULL,
		-- L'instant de chargement du GTFS (cf. useStaticGtfs) : un autre, et la journée se replanifie.
		gtfs_version INTEGER NOT NULL,
		planned_at   INTEGER NOT NULL
	) STRICT;

	-- Les lignes, telles que le dernier GTFS qui les décrivait les nommait et les colorait.
	CREATE TABLE lines (
		route_id   TEXT    PRIMARY KEY,
		name       TEXT    NOT NULL,
		-- Le nom long (route_long_name) ; NULL : le GTFS n'en donnait pas.
		long_name  TEXT,
		-- « #RRGGBB » ; NULL : le GTFS n'en donnait pas.
		color      TEXT,
		text_color TEXT,
		sort_order INTEGER
	) STRICT;

	-- Les quais, sous le dernier nom que le GTFS leur donnait.
	CREATE TABLE stops (
		stop_id TEXT PRIMARY KEY,
		name    TEXT NOT NULL
	) STRICT;

	-- Une course d'une journée de service, telle que le GTFS la décrivait.
	CREATE TABLE courses (
		course_uid          INTEGER PRIMARY KEY AUTOINCREMENT,
		service_date        TEXT    NOT NULL REFERENCES service_days (service_date),
		-- Ce qui la désigne d'un GTFS à l'autre (cf. courseKey) : ligne, sens, quai et heure de départ.
		course_key          TEXT    NOT NULL,
		-- Le trip_id du dernier GTFS qui l'a décrite, pour mémoire : rien ne s'y rattache.
		trip_id             TEXT    NOT NULL,
		route_id            TEXT    NOT NULL,
		direction_id        INTEGER NOT NULL,
		-- La voiture, lue dans le trip_id (cf. voitureOf) : groupe de lignes et numéro, « T7:08 ».
		block_id            TEXT,
		origin_stop_id      TEXT    NOT NULL,
		destination_stop_id TEXT    NOT NULL,
		-- Secondes depuis le minuit de la journée de service, au-delà de 24 h après minuit.
		departure           INTEGER NOT NULL,
		arrival             INTEGER NOT NULL,
		-- 1 : inscrite d'après ce qu'on l'a vue faire, le GTFS qui a planifié la journée ne la décrivant pas.
		added               INTEGER NOT NULL DEFAULT 0,
		-- Retirée par un GTFS rechargé avant son départ : elle n'a jamais été à réaliser.
		withdrawn_at        INTEGER,
		-- 1 : annulée par une modification, au dernier état avant son départ.
		cancelled           INTEGER NOT NULL DEFAULT 0,
		-- Le premier et le dernier relevé où, partie, elle annonçait un écart à l'horaire : elle roulait.
		realtime_from       INTEGER,
		realtime_to         INTEGER,
		UNIQUE (service_date, course_key)
	) STRICT;
	CREATE INDEX courses_by_route ON courses (service_date, route_id);
	CREATE INDEX courses_by_block ON courses (service_date, block_id);

	-- Les véhicules publiés sur une course, du premier au dernier relevé. Une course en compte plusieurs
	-- quand un véhicule tombe en rade et qu'un autre la reprend : chacun dit d'où à où il l'a portée.
	CREATE TABLE course_vehicles (
		course_uid    INTEGER NOT NULL REFERENCES courses (course_uid),
		-- Le numéro de parc, « 1923 ».
		vehicle_id    TEXT    NOT NULL,
		first_seen_at INTEGER NOT NULL,
		last_seen_at  INTEGER NOT NULL,
		-- Le quai où il se trouvait au premier et au dernier relevé ; NULL : on ne l'a pas situé.
		first_stop_id TEXT,
		last_stop_id  TEXT,
		PRIMARY KEY (course_uid, vehicle_id)
	) STRICT;

	-- Les passages réels d'un véhicule aux arrêts d'une course, à comparer à l'horaire théorique — celui
	-- du GTFS au moment du passage, recopié ici : un GTFS rechargé depuis n'y change rien.
	CREATE TABLE course_passages (
		course_uid    INTEGER NOT NULL REFERENCES courses (course_uid),
		vehicle_id    TEXT    NOT NULL,
		stop_sequence INTEGER NOT NULL,
		stop_id       TEXT    NOT NULL,
		-- Secondes depuis le minuit de la journée de service ; NULL : le GTFS n'en donnait pas.
		scheduled     INTEGER,
		-- Secondes epoch : l'arrivée à l'arrêt où il s'est arrêté, le départ de son premier arrêt, et pour
		-- un arrêt franchi sans s'arrêter, le relevé qui le trouve au-delà.
		passed_at     INTEGER NOT NULL,
		PRIMARY KEY (course_uid, vehicle_id, stop_sequence)
	) STRICT, WITHOUT ROWID;

	-- Un véhicule retiré à la main d'une course (cf. dismissVehicle) : il n'y est plus jamais inscrit.
	CREATE TABLE course_vehicle_dismissals (
		course_uid   INTEGER NOT NULL REFERENCES courses (course_uid),
		vehicle_id   TEXT    NOT NULL,
		dismissed_at INTEGER NOT NULL,
		PRIMARY KEY (course_uid, vehicle_id)
	) STRICT, WITHOUT ROWID;

	-- Les arrêts d'une course et leur heure théorique, tels que le GTFS les donnait quand on y a vu un
	-- véhicule pour la première fois : la course entière, arrêts non datés compris (cf. course_passages).
	CREATE TABLE course_stops (
		course_uid    INTEGER NOT NULL REFERENCES courses (course_uid),
		stop_sequence INTEGER NOT NULL,
		stop_id       TEXT    NOT NULL,
		-- Secondes depuis le minuit de la journée de service ; NULL : le GTFS n'en donnait pas.
		scheduled     INTEGER,
		PRIMARY KEY (course_uid, stop_sequence)
	) STRICT, WITHOUT ROWID;
	`,
];

/**
 * Ce que le GTFS dit d'une course, tel que l'historique l'inscrit : sa ligne, son sens, sa voiture, et
 * ses terminus avec leur horaire, en secondes depuis le minuit de la journée de service.
 */
type CourseSchedule = {
	routeId: string;
	directionId: number;
	/** La voiture (cf. `voitureOf`), toujours lisible : une course sans voiture ne s'inscrit pas. */
	blockId: string;
	departure: { stopId: string; time: number };
	arrival: { stopId: string; time: number };
};

/**
 * Ce que le GTFS dit de la course (cf. {@link CourseSchedule}) ; `undefined` pour une course qu'il ne
 * décrit pas, sans horaire, ou dont le `trip_id` ne dit pas la voiture : l'historique ne tient que les
 * courses qu'il sait ranger dans une voiture.
 */
function scheduleOf(gtfs: StaticGtfs, tripId: string): CourseSchedule | undefined {
	const blockId = voitureOf(tripId);
	if (blockId === undefined) return undefined;
	const meta = gtfs.trips.get(tripId);
	const stops = gtfs.tripStopSequences.get(tripId);
	const first = stops?.[0];
	const last = stops?.at(-1);
	const departure = gtfs.tripDepartures.get(tripId);
	const arrival = gtfs.tripArrivals.get(tripId);
	if (meta === undefined || first === undefined || last === undefined) return undefined;
	if (departure === undefined || arrival === undefined) return undefined;
	return {
		routeId: meta.routeId,
		directionId: meta.directionId,
		blockId,
		departure: { stopId: first.stopId, time: departure },
		arrival: { stopId: last.stopId, time: arrival },
	};
}

/**
 * La course annonce-t-elle un écart à l'horaire théorique ? Un retard déclaré, ou un horaire annoncé à
 * plus de {@link HISTORY_DEVIATION_TOLERANCE} de celui du GTFS : c'est un renseignement que
 * l'historique retient (cf. `observeRealtime`), pas la preuve qu'elle roule.
 */
export function deviatesFromSchedule(
	tripUpdate: GtfsRealtime.transit_realtime.ITripUpdate,
	schedule: () => readonly TripStop[] | undefined,
	midnight: number,
): boolean {
	const updates = tripUpdate.stopTimeUpdate ?? [];
	// Un retard déclaré suffit : l'horaire théorique, qu'il faut décompacter, ne se lit qu'à défaut.
	if (
		updates.some(({ arrival, departure }) => Number(arrival?.delay ?? 0) !== 0 || Number(departure?.delay ?? 0) !== 0)
	)
		return true;

	const scheduled = new Map(schedule()?.map(({ stopSequence, arrival }) => [stopSequence, midnight + arrival]));
	for (const { stopSequence, arrival, departure } of updates) {
		const expected = typeof stopSequence === "number" ? scheduled.get(stopSequence) : undefined;
		const announced = Number(arrival?.time ?? 0) || Number(departure?.time ?? 0);
		if (expected !== undefined && Number.isFinite(expected) && announced !== 0) {
			if (Math.abs(announced - expected) > HISTORY_DEVIATION_TOLERANCE) return true;
		}
	}

	return false;
}

/**
 * Ce qu'il est advenu d'une course :
 *
 *  - `planned` : à réaliser — son heure de départ n'est pas passée ;
 *  - `running` : en cours — si et seulement si son heure de départ est passée et qu'un véhicule y est
 *    rattaché en ce moment ;
 *  - `done` : réalisée — un véhicule l'a portée jusqu'à son terminus, ou jusqu'à son heure d'arrivée ;
 *  - `cancelled` : supprimée par une modification, sans qu'on l'ait vue rouler ;
 *  - `unobserved` : sans donnée — partie sans véhicule rattaché en ce moment, et rien de ce qui
 *    précède : elle attend un véhicule, ou n'a rien dit d'elle jusqu'à son arrivée.
 *
 * Un écart à l'horaire dans les trip updates ne dit plus rien : seul le véhicule rattaché compte. Ce qu'on
 * a vu rouler l'emporte sur une suppression : une course annulée qu'un véhicule a portée a été réalisée.
 */
export type CourseStatus = "planned" | "running" | "done" | "cancelled" | "unobserved";

/**
 * Un véhicule vu sur une course : du premier au dernier relevé, en secondes epoch, et les arrêts où il
 * se trouvait alors — ceux qu'il a pris et laissés, quand un autre l'a relayé.
 */
export type CourseVehicle = {
	vehicleId: string;
	firstSeenAt: number;
	lastSeenAt: number;
	firstStop: string | null;
	lastStop: string | null;
	/**
	 * Il l'a portée une fois partie. Sinon, il n'a fait que l'attendre à son terminus : un véhicule
	 * tombé en rade avant le départ, que remplace celui qui l'a réalisée.
	 */
	rode: boolean;
};

/** Un arrêt de la course, l'heure théorique de l'arrêt, et le passage réel d'un véhicule s'il a été daté. */
export type CoursePassage = {
	stopSequence: number;
	stopId: string;
	/** Le nom de l'arrêt — à défaut, son code. */
	stop: string;
	/** Secondes depuis le minuit de la journée de service ; `null` : le GTFS n'en donnait pas. */
	scheduled: number | null;
	/** Secondes epoch ; `null` : le passage n'a pas été daté. */
	passedAt: number | null;
};

/** Une course de l'historique dans le détail : sa ligne, sa journée, et les passages de chaque véhicule. */
export type HistoryCourseDetail = {
	date: string;
	midnight: number;
	line: HistoryLine;
	course: HistoryCourse;
	/** Véhicule → les arrêts de la course et ses passages, par rang d'arrêt. */
	passages: Map<string, CoursePassage[]>;
};

/** La suppression qui a touché une course : TCL ne connaît que celle d'une modification. */
export type CourseCancellation = { cause: "modification" };

/** Une course de l'historique, telle que le GTFS la décrivait, et ce qu'il en est advenu. */
export type HistoryCourse = {
	courseId: number;
	tripId: string;
	routeId: string;
	directionId: number;
	blockId: string | null;
	origin: string;
	destination: string;
	departure: number;
	arrival: number;
	status: CourseStatus;
	/**
	 * Le véhicule qui la porte en ce moment, celui qui l'a menée à son terme — le dernier, quand un autre
	 * a relayé un véhicule tombé en rade —, ou celui qui la portait avant qu'on le perde de vue ; `null`
	 * sans lui. Un véhicule qui attend la course à son terminus n'y est pas encore rattaché.
	 */
	vehicleId: string | null;
	/** Tous ceux qu'on y a vus, dans l'ordre où ils l'ont prise. */
	vehicles: CourseVehicle[];
	/** La suppression qui l'a touchée — même démentie depuis par un véhicule. */
	cancellation: CourseCancellation | null;
	/** Elle a annoncé un écart à l'horaire — un renseignement : seul un véhicule rattaché dit qu'elle roule. */
	realtimeSeen: boolean;
};

/** Une ligne, sous son dernier nom connu. */
export type HistoryLine = {
	routeId: string;
	name: string;
	longName: string | null;
	color: string | null;
	textColor: string | null;
	sortOrder: number | null;
};

/** Une journée de service de l'historique, vue d'une ligne. */
export type HistoryDay = {
	date: string;
	midnight: number;
	/** Les lignes qui ont au moins une course ce jour-là, dans l'ordre du réseau. */
	lines: HistoryLine[];
	/** La ligne montrée — celle demandée, à défaut la première du réseau ; `null` sans aucune. */
	routeId: string | null;
	/**
	 * Les courses de la ligne, et celles de ses voitures sur d'autres lignes — une voiture se suit d'un
	 * bout à l'autre de sa journée —, par départ. Celles qu'un GTFS rechargé a retirées n'y sont pas.
	 */
	courses: HistoryCourse[];
};

/** Ce que l'historique garde en mémoire d'une course des journées tenues prévues. */
type ActiveCourse = {
	uid: number;
	tripId: string;
	midnight: number;
	departure: number;
	arrival: number;
	cancelled: boolean;
};

type CourseRow = {
	course_uid: number;
	trip_id: string;
	route_id: string;
	direction_id: number;
	block_id: string | null;
	origin_stop_id: string;
	destination_stop_id: string;
	departure: number;
	arrival: number;
	cancelled: number;
	realtime_from: number | null;
};

type VehicleRow = {
	course_uid: number;
	vehicle_id: string;
	first_seen_at: number;
	last_seen_at: number;
	first_stop_id: string | null;
	last_stop_id: string | null;
};
type PassageRow = {
	vehicle_id: string;
	stop_sequence: number;
	stop_id: string;
	scheduled: number | null;
	passed_at: number;
};
type CourseStopRow = { stop_sequence: number; stop_id: string; scheduled: number | null };
type LineRow = {
	route_id: string;
	name: string;
	long_name: string | null;
	color: string | null;
	text_color: string | null;
	sort_order: number | null;
};

/**
 * L'historique des voitures : pour chaque journée de service, les courses que le GTFS prévoyait, et ce
 * qu'il en est advenu — réalisées, et par quel véhicule ; supprimées ; restées sans nouvelles. Tout le
 * réseau y est, SIRI Lite comme Pysae — à ceci près qu'une course dont le `trip_id` ne dit pas la voiture
 * n'y est pas (cf. `voitureOf`) : la frise n'aurait pas de ligne où la ranger.
 *
 * Il est fait pour durer plus longtemps que le GTFS qui l'a rempli. Une journée s'inscrit telle que le
 * GTFS la prévoit, dès la veille (cf. {@link PLANNED_DAYS}), et une course s'y désigne par sa ligne, son
 * sens, son quai et son heure de départ (cf. `courseKey`), jamais par son `trip_id` : un GTFS rechargé
 * qui renumérote ses courses les retrouve. Il ne réécrit que l'avenir. Une course qui n'est pas partie
 * prend ce qu'il en dit — voiture, terminus, arrivée —, et celle qu'il ne décrit plus est retirée ;
 * une course partie n'en bouge plus, qu'il la décrive autrement ou plus du tout.
 *
 * Ce qu'on voit rouler s'y rattache de la même façon : la course que le flux publie est rapportée à sa
 * clé dans le GTFS chargé. Une course qu'on voit rouler et que la journée inscrite ne connaît pas — le
 * GTFS a changé depuis son départ — y est ajoutée : elle a roulé.
 *
 * Rien de ce qu'il fait ne fait échouer le feed : une erreur de la base se dit au journal, et le relevé
 * suit son cours.
 */
export function useServiceHistory(path: string, staticGtfs: { data: StaticGtfs; importedAt: Temporal.Instant }) {
	mkdirSync(dirname(path), { recursive: true });

	const db = new DatabaseSync(path);
	db.exec("PRAGMA journal_mode = WAL");
	db.exec("PRAGMA synchronous = NORMAL");
	db.exec("PRAGMA foreign_keys = ON");
	db.exec("PRAGMA busy_timeout = 2000");
	migrate(db);

	const statements = {
		day: db.prepare("SELECT midnight, gtfs_version FROM service_days WHERE service_date = ?"),
		upsertDay: db.prepare(
			`INSERT INTO service_days (service_date, midnight, gtfs_version, planned_at) VALUES (?, ?, ?, ?)
			 ON CONFLICT (service_date) DO UPDATE SET gtfs_version = excluded.gtfs_version, planned_at = excluded.planned_at`,
		),
		dates: db.prepare("SELECT service_date FROM service_days ORDER BY service_date"),
		upsertLine: db.prepare(
			`INSERT INTO lines (route_id, name, long_name, color, text_color, sort_order) VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT (route_id) DO UPDATE SET name = excluded.name, long_name = excluded.long_name,
			 color = excluded.color, text_color = excluded.text_color, sort_order = excluded.sort_order`,
		),
		upsertStop: db.prepare(
			"INSERT INTO stops (stop_id, name) VALUES (?, ?) ON CONFLICT (stop_id) DO UPDATE SET name = excluded.name",
		),
		dayCourses: db.prepare(
			"SELECT course_uid, course_key, departure, withdrawn_at FROM courses WHERE service_date = ?",
		),
		courseByKey: db.prepare(
			"SELECT course_uid, departure, arrival, withdrawn_at FROM courses WHERE service_date = ? AND course_key = ?",
		),
		restoreCourse: db.prepare("UPDATE courses SET withdrawn_at = NULL WHERE course_uid = ?"),
		insertCourse: db.prepare(
			`INSERT INTO courses (service_date, course_key, trip_id, route_id, direction_id, block_id, origin_stop_id,
			 destination_stop_id, departure, arrival, added) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		),
		// Une course qui n'est pas partie prend ce que le GTFS rechargé en dit ; rien ne s'écrit s'il n'en
		// dit rien de neuf.
		refreshCourse: db.prepare(
			`UPDATE courses SET trip_id = ?, block_id = ?, destination_stop_id = ?, arrival = ?, withdrawn_at = NULL
			 WHERE course_uid = ? AND (trip_id IS NOT ? OR block_id IS NOT ? OR destination_stop_id IS NOT ?
			 OR arrival IS NOT ? OR withdrawn_at IS NOT NULL)`,
		),
		withdrawCourse: db.prepare("UPDATE courses SET withdrawn_at = ? WHERE course_uid = ?"),
		activeCourses: db.prepare(
			`SELECT c.course_uid, c.trip_id, c.departure, c.arrival, c.cancelled, d.midnight
			 FROM courses c JOIN service_days d USING (service_date)
			 WHERE c.service_date = ? AND c.withdrawn_at IS NULL`,
		),
		setCancelled: db.prepare("UPDATE courses SET cancelled = ? WHERE course_uid = ?"),
		upsertVehicle: db.prepare(
			`INSERT INTO course_vehicles (course_uid, vehicle_id, first_seen_at, last_seen_at, first_stop_id, last_stop_id)
			 VALUES (?1, ?2, ?3, ?3, ?4, ?5)
			 ON CONFLICT (course_uid, vehicle_id) DO UPDATE SET last_seen_at = MAX(last_seen_at, excluded.last_seen_at),
			 first_stop_id = COALESCE(first_stop_id, excluded.first_stop_id),
			 last_stop_id = COALESCE(excluded.last_stop_id, last_stop_id)`,
		),
		insertPassage: db.prepare(
			`INSERT INTO course_passages (course_uid, vehicle_id, stop_sequence, stop_id, scheduled, passed_at)
			 VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
		),
		courseById: db.prepare(
			`SELECT c.course_uid, c.trip_id, c.route_id, c.direction_id, c.block_id, c.origin_stop_id,
			 c.destination_stop_id, c.departure, c.arrival, c.cancelled, c.realtime_from, c.service_date, d.midnight
			 FROM courses c JOIN service_days d USING (service_date) WHERE c.course_uid = ?`,
		),
		courseVehicles: db.prepare(
			`SELECT course_uid, vehicle_id, first_seen_at, last_seen_at, first_stop_id, last_stop_id
			 FROM course_vehicles WHERE course_uid = ?`,
		),
		insertCourseStop: db.prepare(
			`INSERT INTO course_stops (course_uid, stop_sequence, stop_id, scheduled) VALUES (?, ?, ?, ?)
			 ON CONFLICT DO NOTHING`,
		),
		courseStops: db.prepare(
			"SELECT stop_sequence, stop_id, scheduled FROM course_stops WHERE course_uid = ? ORDER BY stop_sequence",
		),
		coursePassages: db.prepare(
			`SELECT vehicle_id, stop_sequence, stop_id, scheduled, passed_at FROM course_passages
			 WHERE course_uid = ? ORDER BY vehicle_id, stop_sequence`,
		),
		courseStopNames: db.prepare(
			`SELECT stop_id, name FROM stops WHERE stop_id IN (
			 SELECT origin_stop_id FROM courses WHERE course_uid = ?1
			 UNION SELECT destination_stop_id FROM courses WHERE course_uid = ?1
			 UNION SELECT first_stop_id FROM course_vehicles WHERE course_uid = ?1
			 UNION SELECT last_stop_id FROM course_vehicles WHERE course_uid = ?1
			 UNION SELECT stop_id FROM course_passages WHERE course_uid = ?1
			 UNION SELECT stop_id FROM course_stops WHERE course_uid = ?1)`,
		),
		line: db.prepare("SELECT route_id, name, long_name, color, text_color, sort_order FROM lines WHERE route_id = ?"),
		dismissals: db.prepare("SELECT course_uid, vehicle_id FROM course_vehicle_dismissals"),
		insertDismissal: db.prepare(
			`INSERT INTO course_vehicle_dismissals (course_uid, vehicle_id, dismissed_at) VALUES (?, ?, ?)
			 ON CONFLICT DO NOTHING`,
		),
		deleteVehicle: db.prepare("DELETE FROM course_vehicles WHERE course_uid = ? AND vehicle_id = ?"),
		deletePassages: db.prepare("DELETE FROM course_passages WHERE course_uid = ? AND vehicle_id = ?"),
		setRealtime: db.prepare(
			"UPDATE courses SET realtime_from = COALESCE(realtime_from, ?), realtime_to = ? WHERE course_uid = ?",
		),
		dayLines: db.prepare(
			`SELECT l.route_id, l.name, l.long_name, l.color, l.text_color, l.sort_order FROM lines l
			 WHERE l.route_id IN (SELECT DISTINCT route_id FROM courses WHERE service_date = ? AND withdrawn_at IS NULL)`,
		),
		stopNames: db.prepare(
			`SELECT stop_id, name FROM stops WHERE stop_id IN (
			 SELECT origin_stop_id FROM courses WHERE service_date = ?1
			 UNION SELECT destination_stop_id FROM courses WHERE service_date = ?1
			 UNION SELECT v.first_stop_id FROM course_vehicles v JOIN courses c USING (course_uid) WHERE c.service_date = ?1
			 UNION SELECT v.last_stop_id FROM course_vehicles v JOIN courses c USING (course_uid) WHERE c.service_date = ?1)`,
		),
	};

	// Les courses d'une ligne, et toutes celles des voitures qui la desservent ce jour-là.
	const LINE_SCOPE = `c.service_date = ?1 AND c.withdrawn_at IS NULL AND (c.route_id = ?2 OR c.block_id IN (
		SELECT block_id FROM courses WHERE service_date = ?1 AND route_id = ?2 AND block_id IS NOT NULL
		AND withdrawn_at IS NULL))`;
	const lineStatements = {
		courses: db.prepare(
			`SELECT c.course_uid, c.trip_id, c.route_id, c.direction_id, c.block_id, c.origin_stop_id,
			 c.destination_stop_id, c.departure, c.arrival, c.cancelled, c.realtime_from
			 FROM courses c WHERE ${LINE_SCOPE} ORDER BY c.departure`,
		),
		vehicles: db.prepare(
			`SELECT v.course_uid, v.vehicle_id, v.first_seen_at, v.last_seen_at, v.first_stop_id, v.last_stop_id
			 FROM course_vehicles v JOIN courses c USING (course_uid) WHERE ${LINE_SCOPE}`,
		),
	};

	/** Le GTFS d'après lequel les clés de {@link uids} ont été calculées. */
	let gtfsVersion: number | undefined;
	/** Course du GTFS chargé et journée (cf. `tripRun`) → course de l'historique. */
	const uids = new Map<string, number>();
	/** Les courses des journées tenues prévues (cf. {@link PLANNED_DAYS}). */
	const active = new Map<number, ActiveCourse>();
	/** Les journées dont {@link active} porte les courses. */
	let activeDates: string[] = [];
	/**
	 * « course|véhicule » → quand son dernier relevé a été écrit (cf. {@link HISTORY_WRITE_INTERVAL}), et
	 * à quel arrêt.
	 */
	const vehicleWrites = new Map<string, { at: number; stopId: string | null }>();
	/** Les courses dont les arrêts sont recopiés (cf. {@link recordCourseStops}). */
	const stopsWritten = new Set<number>();
	/** Course → quand son dernier écart à l'horaire a été écrit. */
	const realtimeWrites = new Map<number, number>();
	/**
	 * Course → les véhicules qu'on y voit en ce moment : depuis quand sans interruption, et jusqu'à quel
	 * relevé. Deux à la fois le temps d'une relève, le véhicule en rade étant encore publié.
	 */
	const live = new Map<number, Map<string, { since: number; at: number }>>();
	/**
	 * « course|véhicule » → le rang de l'arrêt le plus avancé où on l'a situé, s'il y était arrêté, l'instant
	 * de sa position et celui du relevé : c'est de là qu'on date les arrêts qu'il franchit au relevé suivant.
	 */
	const tracks = new Map<string, { sequence: number; stopped: boolean; at: number; seenAt: number }>();

	/**
	 * « course|véhicule » des affectations retirées à la main (cf. `dismissVehicle`) : le véhicule n'y est
	 * plus inscrit, même s'il la porte encore dans le feed.
	 */
	const dismissed = new Set(
		(statements.dismissals.all() as { course_uid: number; vehicle_id: string }[]).map(
			({ course_uid, vehicle_id }) => `${course_uid}|${vehicle_id}`,
		),
	);

	/** Un écrivain de l'historique : d'un bloc, et sans jamais faire échouer l'appelant. */
	const write = <T extends unknown[]>(label: string, run: (...args: T) => void) => {
		return (...args: T): void => {
			try {
				db.exec("BEGIN");
				try {
					run(...args);
					db.exec("COMMIT");
				} catch (cause) {
					db.exec("ROLLBACK");
					throw cause;
				}
			} catch (cause) {
				console.error(`✘ Service history: ${label} failed.`, cause);
			}
		};
	};

	/** Le nom et les couleurs de la ligne, tels que le GTFS chargé les donne. */
	const recordLine = (gtfs: StaticGtfs, routeId: string) => {
		const colors = gtfs.routeColors.get(routeId);
		statements.upsertLine.run(
			routeId,
			gtfs.routeNames.get(routeId) ?? routeId.split(":").at(-1) ?? routeId,
			gtfs.routeLongNames.get(routeId) ?? null,
			colors?.color ?? null,
			colors?.textColor ?? null,
			gtfs.routeSortOrders.get(routeId) ?? null,
		);
	};

	const recordStop = (gtfs: StaticGtfs, stopId: string) => {
		const name = gtfs.stopNames.get(stopId);
		if (name !== undefined) statements.upsertStop.run(stopId, name);
	};

	/** Inscrit une course d'après ce qu'en dit `schedule` ; rend son identifiant. */
	const insertCourse = (date: string, tripId: string, schedule: CourseSchedule, added: boolean): number => {
		const { lastInsertRowid } = statements.insertCourse.run(
			date,
			keyOf(schedule),
			tripId,
			schedule.routeId,
			schedule.directionId,
			schedule.blockId,
			schedule.departure.stopId,
			schedule.arrival.stopId,
			schedule.departure.time,
			schedule.arrival.time,
			added ? 1 : 0,
		);
		return Number(lastInsertRowid);
	};

	/**
	 * Inscrit la journée telle que le GTFS chargé la prévoit. Une journée encore jamais inscrite l'est
	 * tout entière, courses parties comprises — c'est ce qui était prévu, même si on ne les a pas vues
	 * partir. Il en va de même d'une journée inscrite vide : le GTFS d'alors ne la couvrait pas — il
	 * commençait au lendemain, ou était échu —, et elle n'a rien à protéger. Sinon, seul l'avenir se
	 * réécrit : les courses qui ne sont pas parties prennent ce que le GTFS en dit, s'y ajoutent ou s'en
	 * retirent.
	 */
	const planDay = (gtfs: StaticGtfs, day: ServiceDay, version: number, nowSeconds: number) => {
		statements.upsertDay.run(day.date, day.midnight, version, nowSeconds);

		const existing = new Map(
			(
				statements.dayCourses.all(day.date) as {
					course_uid: number;
					course_key: string;
					departure: number;
					withdrawn_at: number | null;
				}[]
			).map((row) => [row.course_key, row]),
		);
		const fresh = existing.size === 0;
		const departed = (departure: number) => day.midnight + departure <= nowSeconds;
		const planned = new Set<string>();
		const routes = new Set<string>();
		const stops = new Set<string>();

		for (const serviceId of day.services) {
			for (const tripId of gtfs.serviceTrips.get(serviceId) ?? []) {
				const schedule = scheduleOf(gtfs, tripId);
				if (schedule === undefined) continue;
				const key = keyOf(schedule);
				// Deux services du jour qui décrivent la même course : elle n'est à réaliser qu'une fois.
				if (planned.has(key)) continue;
				planned.add(key);
				routes.add(schedule.routeId);
				stops.add(schedule.departure.stopId).add(schedule.arrival.stopId);

				const prior = existing.get(key);
				if (prior === undefined) {
					if (fresh || !departed(schedule.departure.time)) insertCourse(day.date, tripId, schedule, false);
				} else if (!departed(prior.departure)) {
					const { blockId, arrival } = schedule;
					statements.refreshCourse.run(
						tripId,
						blockId,
						arrival.stopId,
						arrival.time,
						prior.course_uid,
						tripId,
						blockId,
						arrival.stopId,
						arrival.time,
					);
				}
			}
		}

		// Ce que le GTFS ne prévoit plus et qui n'est pas parti n'est plus à réaliser.
		if (!fresh) {
			for (const [key, prior] of existing) {
				if (planned.has(key) || prior.withdrawn_at !== null || departed(prior.departure)) continue;
				statements.withdrawCourse.run(nowSeconds, prior.course_uid);
			}
		}

		for (const routeId of routes) recordLine(gtfs, routeId);
		for (const stopId of stops) recordStop(gtfs, stopId);
	};

	/** Recharge en mémoire les courses des journées tenues prévues, et oublie celles qui en sont sorties. */
	const loadActive = (dates: string[]) => {
		active.clear();
		for (const date of dates) {
			const rows = statements.activeCourses.all(date) as {
				course_uid: number;
				trip_id: string;
				departure: number;
				arrival: number;
				cancelled: number;
				midnight: number;
			}[];
			for (const row of rows) {
				active.set(row.course_uid, {
					uid: row.course_uid,
					tripId: row.trip_id,
					midnight: row.midnight,
					departure: row.departure,
					arrival: row.arrival,
					cancelled: row.cancelled === 1,
				});
			}
		}
		activeDates = dates;

		const keeps = (uid: number) => active.has(uid);
		for (const map of [vehicleWrites, tracks]) {
			for (const key of map.keys()) if (!keeps(Number(key.split("|")[0]))) map.delete(key);
		}
		for (const map of [realtimeWrites, live]) {
			for (const uid of map.keys()) if (!keeps(uid)) map.delete(uid);
		}
		for (const uid of stopsWritten) if (!keeps(uid)) stopsWritten.delete(uid);
	};

	/**
	 * La course de l'historique que désigne une course du GTFS chargé ce jour-là : celle de même clé, et à
	 * défaut une course ajoutée — la journée inscrite ne la prévoyait pas, elle a pourtant roulé.
	 * `undefined` pour une course que le GTFS ne décrit pas, ou d'une journée que l'historique n'a pas
	 * inscrite.
	 */
	const courseOf = (run: ServiceRun): number | undefined => {
		const cacheKey = tripRun(run.tripId, run.date);
		const cached = uids.get(cacheKey);
		if (cached !== undefined) return cached;

		const gtfs = staticGtfs.data;
		const schedule = scheduleOf(gtfs, run.tripId);
		if (schedule === undefined) return undefined;
		const uid = ensureCourse(gtfs, run.date, run.tripId, schedule);
		if (uid !== undefined) uids.set(cacheKey, uid);
		return uid;
	};

	/**
	 * La course de cette clé ce jour-là, ajoutée si la journée inscrite ne la connaît pas — ou rendue à la
	 * journée, si un GTFS l'en avait retirée : on la voit rouler, elle était donc bien à réaliser.
	 */
	const ensureCourse = (
		gtfs: StaticGtfs,
		date: string,
		tripId: string,
		schedule: CourseSchedule,
	): number | undefined => {
		const day = statements.day.get(date) as { midnight: number } | undefined;
		if (day === undefined) return undefined;

		const found = statements.courseByKey.get(date, keyOf(schedule)) as
			| { course_uid: number; departure: number; arrival: number; withdrawn_at: number | null }
			| undefined;
		if (found !== undefined && found.withdrawn_at === null) return found.course_uid;

		let course: ActiveCourse;
		if (found !== undefined) {
			statements.restoreCourse.run(found.course_uid);
			course = {
				uid: found.course_uid,
				tripId,
				midnight: day.midnight,
				departure: found.departure,
				arrival: found.arrival,
				cancelled: false,
			};
		} else {
			course = {
				uid: insertCourse(date, tripId, schedule, true),
				tripId,
				midnight: day.midnight,
				departure: schedule.departure.time,
				arrival: schedule.arrival.time,
				cancelled: false,
			};
			recordLine(gtfs, schedule.routeId);
			recordStop(gtfs, schedule.departure.stopId);
			recordStop(gtfs, schedule.arrival.stopId);
		}
		if (activeDates.includes(date)) active.set(course.uid, course);
		return course.uid;
	};

	/**
	 * Date les arrêts de la course que le véhicule a franchis depuis le relevé précédent : ceux qui
	 * précèdent l'arrêt où on le situe maintenant, et celui-ci s'il y est arrêté — à l'instant de sa
	 * position, et non à celui du flux. Un arrêt où il était arrêté se date ainsi à son arrivée, et celui
	 * qu'il quitte, à son départ ; son premier arrêt ne se date qu'au départ, et non à son arrivée au
	 * terminus, où il patiente.
	 *
	 * Rien ne se date sans suivi continu : au premier relevé — le véhicule qui reprend une course en cours
	 * n'a pas franchi les arrêts d'avant —, ni quand on l'a perdu de vue plus de {@link HISTORY_PASSAGE_GAP}.
	 * Le départ d'un arrêt où il était arrêté se date toujours, si longtemps qu'il y soit resté : sa position
	 * n'avance pas pendant qu'il patiente. Plusieurs arrêts franchis d'un coup, eux, ne se datent que si sa
	 * position avançait encore — une source figée qui reprend les daterait tous de l'instant où elle les
	 * relâche —, et pas plus de {@link HISTORY_PASSAGE_JUMP} à la fois. Un passage déjà
	 * daté ne se redate pas.
	 */
	const recordPassages = (gtfs: StaticGtfs, uid: number, observation: VehicleObservation, nowSeconds: number) => {
		const { run, vehicleId, stopSequence, stoppedAt } = observation;
		const stops = gtfs.tripStopSequences.get(run.tripId);
		if (stops === undefined) return;
		recordCourseStops(gtfs, uid, stops);
		if (stopSequence === null) return;

		const at = Math.min(observation.timestamp ?? nowSeconds, nowSeconds);
		const key = `${uid}|${vehicleId}`;
		const track = tracks.get(key);
		tracks.set(key, {
			sequence: Math.max(track?.sequence ?? stopSequence, stopSequence),
			stopped: stoppedAt || (track?.stopped === true && track.sequence === stopSequence),
			at,
			seenAt: nowSeconds,
		});

		const crossed =
			track !== undefined && nowSeconds - track.seenAt <= HISTORY_PASSAGE_GAP
				? stops.filter((stop) => stop.stopSequence >= track.sequence && stop.stopSequence < stopSequence)
				: [];
		const leftDwell = track?.stopped === true && crossed.length === 1 && crossed[0]?.stopSequence === track.sequence;
		const dated =
			leftDwell ||
			(track !== undefined && at - track.at <= HISTORY_PASSAGE_GAP && crossed.length <= HISTORY_PASSAGE_JUMP)
				? crossed
				: [];
		const first = stops[0]?.stopSequence;
		const reached =
			stoppedAt && stopSequence !== first ? stops.filter((stop) => stop.stopSequence === stopSequence) : [];
		for (const stop of [...dated, ...reached]) {
			statements.insertPassage.run(
				uid,
				vehicleId,
				stop.stopSequence,
				stop.stopId,
				Number.isFinite(stop.arrival) ? stop.arrival : null,
				at,
			);
			recordStop(gtfs, stop.stopId);
		}
	};

	/**
	 * Recopie les arrêts de la course et leur heure théorique, la première fois qu'on y voit un véhicule :
	 * la fenêtre de la course les montre tous, datés ou non. Un GTFS rechargé depuis n'y change rien.
	 */
	const recordCourseStops = (gtfs: StaticGtfs, uid: number, stops: readonly TripStop[]) => {
		if (stopsWritten.has(uid)) return;
		for (const stop of stops) {
			statements.insertCourseStop.run(
				uid,
				stop.stopSequence,
				stop.stopId,
				Number.isFinite(stop.arrival) ? stop.arrival : null,
			);
			recordStop(gtfs, stop.stopId);
		}
		stopsWritten.add(uid);
	};

	/** Ce que la course est devenue, d'après ce que l'historique en sait (cf. {@link CourseStatus}). */
	const describe = (
		row: CourseRow,
		midnight: number,
		seen: readonly VehicleRow[],
		names: ReadonlyMap<string, string>,
		nowSeconds: number,
	): HistoryCourse => {
		const departsAt = midnight + row.departure;
		const arrivesAt = midnight + row.arrival;
		const cancellation: CourseCancellation | null = row.cancelled === 1 ? { cause: "modification" } : null;

		// Dans l'ordre où ils l'ont prise une fois partie : un véhicule qui en relaie un autre tombé en
		// rade vient après lui. Ceux qui ne l'ont qu'attendue à son terminus passent devant.
		const stopName = (stopId: string | null) => (stopId === null ? null : (names.get(stopId) ?? stopId));
		const legs = seen
			.map(
				(vehicle): CourseVehicle => ({
					vehicleId: vehicle.vehicle_id,
					firstSeenAt: vehicle.first_seen_at,
					lastSeenAt: vehicle.last_seen_at,
					firstStop: stopName(vehicle.first_stop_id),
					lastStop: stopName(vehicle.last_stop_id),
					rode: vehicle.last_seen_at >= departsAt,
				}),
			)
			.sort(
				(a, b) =>
					Number(a.rode) - Number(b.rode) ||
					Math.max(a.firstSeenAt, departsAt) - Math.max(b.firstSeenAt, departsAt) ||
					a.lastSeenAt - b.lastSeenAt,
			);
		const rode = legs.filter((vehicle) => vehicle.rode);

		// Celui qu'on voit sur la course en ce moment ; deux le temps d'une relève, et c'est alors celui
		// qui vient d'arriver qui la porte — l'autre est en rade.
		const liveVehicle = [...(live.get(row.course_uid) ?? [])]
			.filter(([, presence]) => nowSeconds - presence.at <= HISTORY_LIVE_WINDOW)
			.sort(([, a], [, b]) => b.since - a.since)[0]?.[0];
		const departed = departsAt <= nowSeconds;
		const realtimeSeen = row.realtime_from !== null;

		// Ceux qui l'ont portée une fois partie, et jusqu'où : un véhicule vu en route vers son terminus,
		// ou à quai, l'a menée à son terme.
		const riders = seen.filter((vehicle) => vehicle.last_seen_at >= departsAt);
		const reachedTerminus = riders.some((vehicle) => vehicle.last_stop_id === row.destination_stop_id);

		let status: CourseStatus;
		let vehicleId: string | null = null;
		if (departed && liveVehicle !== undefined) {
			status = "running";
			vehicleId = liveVehicle;
		} else if (rode.length > 0 && (reachedTerminus || nowSeconds >= arrivesAt)) {
			status = "done";
			// Celui qui l'a menée à son terme.
			vehicleId = rode.at(-1)?.vehicleId ?? null;
		} else if (row.cancelled === 1 && rode.length === 0) {
			status = "cancelled";
		} else if (!departed) {
			status = "planned";
			// Parti en avance de son terminus, il la porte déjà.
			vehicleId = liveVehicle ?? null;
		} else {
			status = "unobserved";
			// Celui qui la portait, perdu de vue depuis.
			vehicleId = rode.at(-1)?.vehicleId ?? null;
		}

		return {
			courseId: row.course_uid,
			tripId: row.trip_id,
			routeId: row.route_id,
			directionId: row.direction_id,
			blockId: row.block_id,
			origin: names.get(row.origin_stop_id) ?? row.origin_stop_id,
			destination: names.get(row.destination_stop_id) ?? row.destination_stop_id,
			departure: row.departure,
			arrival: row.arrival,
			status,
			vehicleId,
			vehicles: legs,
			cancellation,
			realtimeSeen,
		};
	};

	return {
		/**
		 * Inscrit les journées tenues prévues (cf. {@link PLANNED_DAYS}) que le GTFS chargé n'a pas encore
		 * planifiées : celles qu'on n'a jamais vues, et toutes à chaque GTFS rechargé. Ne coûte rien
		 * d'autre que trois lectures quand il n'y a rien à faire.
		 */
		plan: write("planning", (nowSeconds: number) => {
			const gtfs = staticGtfs.data;
			// Sans GTFS chargé — le tout premier chargement a échoué —, il n'y a rien à prévoir : une journée
			// planifiée vide se replanifiera bien au suivant, mais autant ne rien écrire d'ici là.
			if (gtfs.trips.size === 0) return;
			const version = Math.floor(staticGtfs.importedAt.epochMilliseconds / 1000);
			if (version !== gtfsVersion) {
				uids.clear();
				gtfsVersion = version;
			}

			const days = serviceDays(gtfs, PLANNED_DAYS);
			let replanned = false;
			for (const day of days) {
				const row = statements.day.get(day.date) as { gtfs_version: number } | undefined;
				if (row?.gtfs_version === version) continue;
				planDay(gtfs, day, version, nowSeconds);
				replanned = true;
			}

			const dates = days.map((day) => day.date);
			if (replanned || dates.join() !== activeDates.join()) loadActive(dates);
		}),

		/**
		 * Les véhicules que le feed publie sur une course, à ce relevé des positions, et le quai où il les
		 * situe — SIRI Lite et Pysae, tels qu'ils se publient. Il n'est rattaché à la course qu'une fois parti
		 * de son terminus ; un véhicule qui y reste bien après son arrivée n'en dit rien (cf.
		 * {@link HISTORY_OBSERVATION_SLACK}).
		 *
		 * Un véhicule qui tombe en rade cesse d'être publié, et celui qui reprend la course y paraît à son
		 * tour : chacun garde d'où à où il l'a portée. Le
		 * dernier relevé s'écrit donc à chaque arrêt, et pas seulement toutes les
		 * {@link HISTORY_WRITE_INTERVAL} : c'est là que se lit l'endroit de la relève.
		 *
		 * Chaque arrêt franchi se date, pour comparer le réel au théorique (cf. {@link recordPassages}).
		 */
		observeVehicles: write("vehicle observation", (observations: readonly VehicleObservation[], nowSeconds: number) => {
			const gtfs = staticGtfs.data;
			for (const observation of observations) {
				const { run, vehicleId, stopId } = observation;
				const uid = courseOf(run);
				const course = uid === undefined ? undefined : active.get(uid);
				if (uid === undefined || course === undefined) continue;

				const departsAt = course.midnight + course.departure;
				const arrivesAt = course.midnight + course.arrival;
				if (nowSeconds < departsAt - HISTORY_OBSERVATION_SLACK || nowSeconds > arrivesAt + HISTORY_OBSERVATION_SLACK)
					continue;

				// Retiré à la main de cette course : il n'y est plus inscrit, quoi qu'en dise le feed.
				if (dismissed.has(`${uid}|${vehicleId}`)) continue;

				// Ses passages se suivent dès le terminus — c'est là que se date son départ —, mais il n'est
				// rattaché à la course qu'une fois parti : situé au-delà du premier arrêt, ou, faute de le
				// situer, passé l'heure de départ. Celui qui l'attend à quai ne l'a pas encore prise.
				recordPassages(gtfs, uid, observation, nowSeconds);
				const key = `${uid}|${vehicleId}`;
				const first = gtfs.tripStopSequences.get(run.tripId)?.[0]?.stopSequence;
				const leftTerminus =
					observation.stopSequence !== null && first !== undefined
						? observation.stopSequence > first
						: nowSeconds >= departsAt;
				if (!leftTerminus) continue;

				// Revu après plus d'une fenêtre d'absence, il repart d'une nouvelle présence : c'est ce qui
				// départage, pendant une relève, celui qui arrive de celui qui reste en rade.
				const onCourse = live.get(uid) ?? new Map<string, { since: number; at: number }>();
				const previous = onCourse.get(vehicleId);
				const since =
					previous !== undefined && nowSeconds - previous.at <= HISTORY_LIVE_WINDOW ? previous.since : nowSeconds;
				onCourse.set(vehicleId, { since, at: nowSeconds });
				live.set(uid, onCourse);

				const written = vehicleWrites.get(key);
				if (
					written !== undefined &&
					written.stopId === stopId &&
					nowSeconds - written.at < HISTORY_WRITE_INTERVAL &&
					!(written.at < departsAt && nowSeconds >= departsAt)
				)
					continue;
				// Le premier quai n'est retenu qu'à la première écriture, et c'est l'arrêt de référence de ce
				// relevé (cf. referenceStopOf) : l'heure affichée est celle de cette première détection. Un
				// véhicule que la source ne situe qu'en route, déjà loin de son terminus, y est vu pour la
				// première fois là, et non au terminus où il n'a pas été relevé.
				const firstStopId = referenceStopOf(gtfs, observation);
				statements.upsertVehicle.run(uid, vehicleId, nowSeconds, firstStopId, stopId);
				if (firstStopId !== null && firstStopId !== stopId) recordStop(gtfs, firstStopId);
				if (stopId !== null && stopId !== written?.stopId) recordStop(gtfs, stopId);
				vehicleWrites.set(key, { at: nowSeconds, stopId });
			}
		}),

		/**
		 * Les courses qui annoncent un écart à l'horaire, à ce relevé des trip updates (cf.
		 * `deviatesFromSchedule`). C'est un renseignement, pas une preuve qu'elle roule : seul un véhicule
		 * rattaché le dit (cf. {@link CourseStatus}).
		 */
		observeRealtime: write("realtime observation", (runs: readonly ServiceRun[], nowSeconds: number) => {
			for (const run of runs) {
				const uid = courseOf(run);
				const course = uid === undefined ? undefined : active.get(uid);
				if (uid === undefined || course === undefined || course.midnight + course.departure > nowSeconds) continue;

				const written = realtimeWrites.get(uid);
				if (written !== undefined && nowSeconds - written < HISTORY_WRITE_INTERVAL) continue;
				statements.setRealtime.run(nowSeconds, nowSeconds, uid);
				realtimeWrites.set(uid, nowSeconds);
			}
		}),

		/**
		 * Les courses annulées par une modification, au dernier état avant leur départ : une modification
		 * saisie, retirée ou qui expire change celles qui sont à venir, jamais celles qui sont parties.
		 */
		recordCancellations: write(
			"cancellations",
			(isCancelled: (tripId: string, midnight: number) => boolean, nowSeconds: number) => {
				for (const course of active.values()) {
					if (course.midnight + course.departure <= nowSeconds) continue;
					const cancelled = isCancelled(course.tripId, course.midnight);
					if (cancelled === course.cancelled) continue;
					statements.setCancelled.run(cancelled ? 1 : 0, course.uid);
					course.cancelled = cancelled;
				}
			},
		),

		/** Les journées de l'historique, AAAAMMJJ, de la plus ancienne à la plus récente. */
		dates(): string[] {
			return (statements.dates.all() as { service_date: string }[]).map((row) => row.service_date);
		},

		/**
		 * Une journée de l'historique vue d'une ligne — à défaut, de la première du réseau. `undefined` pour
		 * une journée qu'il n'a pas inscrite.
		 */
		day(date: string, routeId: string | null, nowSeconds: number): HistoryDay | undefined {
			const day = statements.day.get(date) as { midnight: number } | undefined;
			if (day === undefined) return undefined;
			const { midnight } = day;

			const lines = (statements.dayLines.all(date) as LineRow[]).map(lineOf).sort(compareLines);
			const line = lines.find((entry) => entry.routeId === routeId) ?? lines[0];
			if (line === undefined) return { date, midnight, lines, routeId: null, courses: [] };

			const scope: SQLInputValue[] = [date, line.routeId];
			const names = new Map(
				(statements.stopNames.all(date) as { stop_id: string; name: string }[]).map((row) => [row.stop_id, row.name]),
			);
			const vehicles = new Map<number, VehicleRow[]>();
			for (const row of lineStatements.vehicles.all(...scope) as VehicleRow[]) {
				const list = vehicles.get(row.course_uid) ?? [];
				list.push(row);
				vehicles.set(row.course_uid, list);
			}

			const courses = (lineStatements.courses.all(...scope) as CourseRow[]).map((row) =>
				describe(row, midnight, vehicles.get(row.course_uid) ?? [], names, nowSeconds),
			);

			return { date, midnight, lines, routeId: line.routeId, courses };
		},

		/**
		 * Retire un véhicule d'une course, à la main : son affectation et ses passages s'effacent, et il n'y
		 * sera plus inscrit, même si le feed l'y publie encore — une affectation fausse que la source répète ne
		 * revient pas au relevé suivant. Le feed, lui, n'en est pas touché. `false` quand le véhicule n'est
		 * pas inscrit sur cette course ; une erreur d'écriture remonte à l'appelant.
		 */
		dismissVehicle(courseId: number, vehicleId: string, nowSeconds: number): boolean {
			const seen = (statements.courseVehicles.all(courseId) as VehicleRow[]).some(
				(vehicle) => vehicle.vehicle_id === vehicleId,
			);
			if (!seen) return false;

			db.exec("BEGIN");
			try {
				statements.insertDismissal.run(courseId, vehicleId, nowSeconds);
				statements.deletePassages.run(courseId, vehicleId);
				statements.deleteVehicle.run(courseId, vehicleId);
				db.exec("COMMIT");
			} catch (cause) {
				db.exec("ROLLBACK");
				throw cause;
			}

			const key = `${courseId}|${vehicleId}`;
			dismissed.add(key);
			vehicleWrites.delete(key);
			tracks.delete(key);
			live.get(courseId)?.delete(vehicleId);
			return true;
		},

		/** Une course de l'historique dans le détail ; `undefined` pour une course qu'il ne connaît pas. */
		course(courseId: number, nowSeconds: number): HistoryCourseDetail | undefined {
			const row = statements.courseById.get(courseId) as
				| (CourseRow & { service_date: string; midnight: number })
				| undefined;
			if (row === undefined) return undefined;
			const lineRow = statements.line.get(row.route_id) as LineRow | undefined;
			const names = new Map(
				(statements.courseStopNames.all(courseId) as { stop_id: string; name: string }[]).map((entry) => [
					entry.stop_id,
					entry.name,
				]),
			);
			const course = describe(
				row,
				row.midnight,
				statements.courseVehicles.all(courseId) as VehicleRow[],
				names,
				nowSeconds,
			);

			// Les arrêts de la course : recopiés quand on y a vu un véhicule, et à défaut — course inscrite
			// avant qu'on les recopie —, ceux du GTFS chargé, s'il la décrit encore.
			const gtfs = staticGtfs.data;
			let stops = (statements.courseStops.all(courseId) as CourseStopRow[]).map((stop) => ({
				stopSequence: stop.stop_sequence,
				stopId: stop.stop_id,
				stop: names.get(stop.stop_id) ?? stop.stop_id,
				scheduled: stop.scheduled,
			}));
			if (stops.length === 0) {
				stops = (gtfs.tripStopSequences.get(row.trip_id) ?? []).map((stop) => ({
					stopSequence: stop.stopSequence,
					stopId: stop.stopId,
					stop: names.get(stop.stopId) ?? gtfs.stopNames.get(stop.stopId) ?? stop.stopId,
					scheduled: Number.isFinite(stop.arrival) ? stop.arrival : null,
				}));
			}

			// Chaque véhicule vu y prend la course entière : ses passages datés, et les autres arrêts sans heure.
			const dated = new Map<string, Map<number, CoursePassage>>();
			for (const vehicle of course.vehicles) dated.set(vehicle.vehicleId, new Map());
			for (const passage of statements.coursePassages.all(courseId) as PassageRow[]) {
				const list = dated.get(passage.vehicle_id) ?? new Map<number, CoursePassage>();
				list.set(passage.stop_sequence, {
					stopSequence: passage.stop_sequence,
					stopId: passage.stop_id,
					stop: names.get(passage.stop_id) ?? passage.stop_id,
					scheduled: passage.scheduled,
					passedAt: passage.passed_at,
				});
				dated.set(passage.vehicle_id, list);
			}
			const passages = new Map<string, CoursePassage[]>();
			for (const [vehicleId, list] of dated) {
				for (const stop of stops)
					if (!list.has(stop.stopSequence)) list.set(stop.stopSequence, { ...stop, passedAt: null });
				passages.set(
					vehicleId,
					[...list.values()].sort((a, b) => a.stopSequence - b.stopSequence),
				);
			}

			return {
				date: row.service_date,
				midnight: row.midnight,
				line:
					lineRow === undefined
						? {
								routeId: row.route_id,
								name: row.route_id,
								longName: null,
								color: null,
								textColor: null,
								sortOrder: null,
							}
						: lineOf(lineRow),
				course,
				passages,
			};
		},
	};
}

/** Ce que le relevé des positions dit d'un véhicule publié sur une course. */
export type VehicleObservation = {
	run: ServiceRun;
	/** Le numéro de parc, « 1923 ». */
	vehicleId: string;
	/** Le quai où on le situe — celui où il est, ou celui vers lequel il va ; `null` : on ne l'a pas situé. */
	stopId: string | null;
	/** Le rang de ce quai dans la course ; `null` : un arrêt de substitution, ou rien de situé. */
	stopSequence: number | null;
	/** Il est arrêté à ce quai (`STOPPED_AT`), et non en route vers lui. */
	stoppedAt: boolean;
	/** L'instant de sa position, en secondes epoch ; `null` : celui du relevé. */
	timestamp: number | null;
};

/**
 * L'arrêt de référence d'un relevé : celui où le véhicule est arrêté (`STOPPED_AT`), sinon celui qui
 * précède, dans la course, l'arrêt vers lequel il roule — le dernier qu'il a laissé derrière lui. Faute de
 * rang dans la course (arrêt de substitution) ou d'arrêt qui précède, le quai où on le situe.
 */
function referenceStopOf(gtfs: StaticGtfs, observation: VehicleObservation): string | null {
	const { stopId, stopSequence, stoppedAt } = observation;
	if (stoppedAt || stopSequence === null) return stopId;
	const stops = gtfs.tripStopSequences.get(observation.run.tripId);
	const index = stops?.findIndex((stop) => stop.stopSequence === stopSequence) ?? -1;
	return index > 0 ? (stops?.[index - 1]?.stopId ?? stopId) : stopId;
}

function lineOf(row: LineRow): HistoryLine {
	return {
		routeId: row.route_id,
		name: row.name,
		longName: row.long_name,
		color: row.color,
		textColor: row.text_color,
		sortOrder: row.sort_order,
	};
}

export type ServiceHistory = ReturnType<typeof useServiceHistory>;

/** La clé d'une course d'un GTFS à l'autre (cf. `courseKey`). */
function keyOf(schedule: CourseSchedule): string {
	return courseKey(schedule.routeId, schedule.directionId, schedule.departure.stopId, schedule.departure.time);
}

/** Dans l'ordre du réseau (`route_sort_order`), puis par nom — les nombres comparés comme tels. */
function compareLines(a: HistoryLine, b: HistoryLine): number {
	const rankA = a.sortOrder ?? Number.POSITIVE_INFINITY;
	const rankB = b.sortOrder ?? Number.POSITIVE_INFINITY;
	if (rankA !== rankB) return rankA < rankB ? -1 : 1;
	return a.name.localeCompare(b.name, "fr", { numeric: true });
}

function migrate(db: DatabaseSync) {
	const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };

	for (let index = version; index < MIGRATIONS.length; index += 1) {
		db.exec("BEGIN");
		try {
			db.exec(MIGRATIONS[index] as string);
			db.exec(`PRAGMA user_version = ${index + 1}`);
			db.exec("COMMIT");
		} catch (cause) {
			db.exec("ROLLBACK");
			throw cause;
		}
	}
}
