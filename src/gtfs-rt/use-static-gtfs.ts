import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

import type { Coordinates } from "../utils/geometry.js";
import { type PackedTables, type UnpackedGtfs, unpackTables } from "./packed-tables.js";

/**
 * Un arrêt dans l'horaire théorique d'une course : sa position (`stop_sequence`), son quai et son heure
 * d'arrivée, en secondes depuis le minuit de la journée de service — au-delà de 86 400 pour une course
 * qui déborde sur le lendemain, `NaN` lorsque `stop_times.txt` ne la donne pas.
 */
export type TripStop = { stopSequence: number; stopId: string; arrival: number };

/** Ce que le GTFS dit d'une course : sa ligne, son sens, et le service qui décide des jours où elle circule. */
export type TripMeta = { routeId: string; directionId: number; serviceId: string };

/**
 * Le calendrier hebdomadaire d'un service : les jours qu'il dessert et l'enveloppe de dates où cela
 * vaut. Les exceptions datées de `calendar_dates.txt` s'y ajoutent ou s'en retranchent ensuite (cf.
 * {@link StaticGtfs.calendarExceptions}).
 */
export type ServiceCalendar = {
	/** Jours desservis, du lundi (indice 0) au dimanche (indice 6), dans l'ordre des colonnes du GTFS. */
	weekdays: boolean[];
	/** Bornes INCLUSES de validité, au format `AAAAMMJJ` du GTFS. Vides si le fichier ne les déclare pas. */
	startDate: string;
	endDate: string;
};

/** Journée ajoutée par une exception de `calendar_dates.txt`. */
export const SERVICE_ADDED = 1;
/** Journée retirée par une exception de `calendar_dates.txt`. */
export const SERVICE_REMOVED = 2;

/**
 * Une table qu'on ne fait que consulter : une `Map`, ou l'une de celles qui se lisent dans les colonnes
 * que le processus de chargement transmet (cf. `unpackTables`). Ce qu'elle rend se lit sans se modifier.
 */
export interface Lookup<K, V> {
	get(key: K): V | undefined;
	readonly size: number;
	[Symbol.iterator](): Iterator<[K, V]>;
}

/** Ce qu'il faut du GTFS de TCL pour y retrouver les courses de Pysae et les lignes des infos trafic. */
export type StaticGtfs = {
	/** routeId → nom commercial de la ligne (`route_short_name`) : « C1 », « T3 ». */
	routeNames: Map<string, string>;
	/** routeId → agence qui l'exploite (`routes.agency_id`). */
	routeAgencies: Map<string, string>;
	/** tripId → ligne, sens et service. */
	trips: Lookup<string, TripMeta>;
	/** tripId → horaire théorique, arrêts dans l'ordre. */
	tripStopSequences: Lookup<string, TripStop[]>;
	/** tripId → arrivée théorique au dernier arrêt, dans la même unité que {@link TripStop.arrival}. */
	tripArrivals: Lookup<string, number>;
	/** serviceId → jours desservis et enveloppe de validité (`calendar.txt`). */
	calendars: Map<string, ServiceCalendar>;
	/**
	 * serviceId → date `AAAAMMJJ` → {@link SERVICE_ADDED} ou {@link SERVICE_REMOVED}, depuis
	 * `calendar_dates.txt`.
	 */
	calendarExceptions: Map<string, Map<string, number>>;
	/** stopId → libellé du quai, tel que le GTFS l'écrit. Les stations n'y figurent pas. */
	stopNames: Map<string, string>;
	/** stopId → coordonnées du quai. */
	stopCoordinates: Map<string, Coordinates>;
};

/**
 * Ce que le processus de chargement transmet tel quel : le GTFS sans ce qui se rapporte à chaque
 * course, qui voyage à part, en colonnes (cf. {@link PackedTables}).
 */
export type LoadedGtfs = Omit<StaticGtfs, keyof UnpackedGtfs>;

/** Le message du processus de chargement : le GTFS et sa signature, ou rien en cas d'échec. */
export type LoaderMessage =
	{ ok: true; data: LoadedGtfs; packed: PackedTables; signature: string | null } | { ok: false; signature: null };

/** Un GTFS vide : celui que l'on sert faute d'avoir jamais pu en charger un. */
function emptyGtfs(): StaticGtfs {
	return {
		routeNames: new Map(),
		routeAgencies: new Map(),
		trips: new Map(),
		tripStopSequences: new Map(),
		tripArrivals: new Map(),
		calendars: new Map(),
		calendarExceptions: new Map(),
		stopNames: new Map(),
		stopCoordinates: new Map(),
	};
}

let currentInterval: NodeJS.Timeout | undefined;

/**
 * Le GTFS statique, tenu à jour : rechargé dès que sa version publiée change, sans quoi les
 * courses de Pysae finissent par ne plus s'y retrouver.
 *
 * Il se charge dans un processus à part (cf. `loadGtfs`) : le GTFS de TCL est lourd — près de trois
 * millions d'horaires —, et le lire ici gèlerait les feeds plusieurs secondes, puis
 * garderait des centaines de mégaoctets d'objets. Le processus rend ses grosses tables en colonnes, et
 * se termine en emportant ce que leur lecture lui a coûté.
 *
 * Un chargement en échec garde le GTFS précédent. Faute du tout premier, c'est un GTFS vide : seul le
 * temps réel de SIRI Lite se publie alors, jusqu'à ce que la vérification suivante en charge un.
 */
export async function useStaticGtfs(url: string, checkInterval: number) {
	const loaded = await loadGtfs(url);
	if (loaded === undefined) console.error("✘ Static GTFS unavailable — starting without it, retrying later.");

	const resource = { data: loaded?.data ?? emptyGtfs() };
	// Signature de la version chargée (ETag/Last-Modified) : sert à détecter un changement sans
	// retélécharger l'archive à chaque vérification. `null` : rien de chargé, la prochaine vérification
	// retente.
	let signature = loaded?.signature ?? null;
	let reloading = false;

	if (currentInterval !== undefined) {
		clearInterval(currentInterval);
	}

	currentInterval = setInterval(async () => {
		if (reloading) return;
		reloading = true;
		try {
			// Vérification légère par HEAD : on ne retélécharge que si la version publiée a changé.
			const remote = await fetchSignature(url);
			if (remote === null || (remote === signature && resource.data.trips.size > 0)) return; // inchangé, ou signature indisponible → on garde

			const next = await loadGtfs(url);
			if (next === undefined || next.data.trips.size === 0) return; // chargement échoué → on garde l'ancien
			resource.data = next.data;
			signature = next.signature;
			console.log("✓ Static GTFS updated (new version published).");
		} finally {
			reloading = false;
		}
	}, checkInterval);

	return resource;
}

/**
 * Charge le GTFS dans un processus à part (cf. `static-gtfs.loader.ts`), et le reconstitue ici.
 * `undefined` si le chargement échoue — archive introuvable, mal formée, ou processus à court de
 * mémoire.
 *
 * Un processus, et non un worker : la lecture coûte des centaines de mégaoctets, et l'allocateur garde
 * pour le processus ce qu'un worker lui a rendu en se terminant. Un processus qui se termine, lui, rend
 * tout au système. Le GTFS revient sérialisé par V8 (cf. `PackedTables`).
 */
async function loadGtfs(url: string): Promise<{ data: StaticGtfs; signature: string | null } | undefined> {
	// En développement (tsx), le module se lit en .ts ; construit, en .js. Le processus hérite des
	// options de celui-ci, le chargeur de tsx compris.
	const loaderPath = fileURLToPath(
		new URL(import.meta.url.endsWith(".ts") ? "./static-gtfs.loader.ts" : "./static-gtfs.loader.js", import.meta.url),
	);

	const message = await new Promise<LoaderMessage | undefined>((resolve) => {
		const child = fork(loaderPath, [url], { serialization: "advanced" });
		let received: LoaderMessage | undefined;
		child.once("message", (value) => {
			received = value as LoaderMessage;
		});
		child.once("error", (cause) => {
			console.error("✘ Static GTFS loader failed!", cause);
		});
		child.once("exit", (code, signal) => {
			if (received === undefined) console.error(`✘ Static GTFS loader exited (code ${code}, signal ${signal}).`);
			resolve(received);
		});
	});

	if (message === undefined || !message.ok) return undefined;

	const startedAt = performance.now();
	const data: StaticGtfs = { ...message.data, ...unpackTables(message.packed) };
	console.log(
		`✓ Static GTFS ready in the main thread in ${Math.round(performance.now() - startedAt)}ms (heap ${Math.round(process.memoryUsage().heapUsed / 1e6)} MB, rss ${Math.round(process.memoryUsage().rss / 1e6)} MB).`,
	);
	return { data, signature: message.signature };
}

/** Normalise un nom d'arrêt : minuscules, sans accents, alphanumérique compacté. */
export function normalizeStopName(name: string): string {
	return name
		.normalize("NFD")
		.replace(/[̀-ͯ]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
}

/** Version publiée du GTFS (ETag de préférence, sinon Last-Modified). `null` si aucun en-tête exploitable. */
export function signatureOf(response: { headers: Headers }): string | null {
	return response.headers.get("etag") ?? response.headers.get("last-modified");
}

/** Requête HEAD légère : renvoie la signature de la version publiée, ou `null` si indisponible. */
async function fetchSignature(url: string): Promise<string | null> {
	try {
		const response = await fetch(url, { method: "HEAD" });
		if (!response.ok) return null;
		return signatureOf(response);
	} catch {
		return null;
	}
}
