if (process.env.API_CREDENTIALS === undefined) {
	throw new Error("Environment variable 'API_CREDENTIALS' must be set!");
}

export const PORT = +(process.env.PORT ?? 3000);
export const REFRESH_INTERVAL = Temporal.Duration.from({ seconds: 20 }).total("milliseconds");
export const SIRI_LITE_API_KEY = btoa(process.env.API_CREDENTIALS);
export const SIRI_LITE_API_URL = "https://data.grandlyon.com/siri-lite/2.0";
export const SWEEP_THRESHOLD = Temporal.Duration.from({ minutes: 10 }).total("milliseconds");

/**
 * Le GTFS statique de TCL : c'est dans ses courses et ses arrêts que se traduit le temps réel de Pysae
 * (cf. `usePysaeFeeds`), et dans ses lignes que se retrouvent celles que citent les infos trafic (cf.
 * `useServiceAlerts`). Les courses et les véhicules de SIRI Lite s'y rapportent déjà.
 */
export const STATIC_GTFS_URL = process.env.STATIC_GTFS_URL ?? "https://gtfs.bus-tracker.fr/tcl.zip";
/**
 * Intervalle de vérification de fraîcheur du GTFS statique : une simple requête HEAD compare la
 * signature (ETag/Last-Modified) et ne déclenche un retéléchargement que si le fichier a changé.
 */
export const GTFS_CHECK_INTERVAL = Temporal.Duration.from({ minutes: 5 }).total("milliseconds");

/** Intervalle de relevé des infos trafic, dans le Situation Exchange de SIRI Lite (cf. `useServiceAlerts`). */
export const SERVICE_ALERTS_INTERVAL = Temporal.Duration.from({ minutes: 1 }).total("milliseconds");

/**
 * Les flux Pysae des lignes que Cars Faure exploite en sous-traitance — 130, 139, 212, 213, N181 et
 * des lignes scolaires. SIRI Lite les connaît, mais sans le moindre horaire temps réel ni la moindre
 * position : c'est Pysae, l'outil d'exploitation du sous-traitant, qui suit ses véhicules.
 *
 * Chaque groupe publie un GTFS-RT (`<groupe>/gtfs-rt`) qui se rapporte à son propre GTFS
 * (`<groupe>/gtfs/pub`) : les arrêts de TCL, mais d'autres identifiants de course, et des courses
 * parfois découpées autrement (cf. `matchCourse`). `routeAliases` traduit les noms de ligne que le
 * seul préfixe « JD » des scolaires ne suffit pas à retrouver dans le GTFS de TCL.
 *
 * Les véhicules sont rangés sous l'opérateur qui les fait rouler, quel que soit le titulaire du lot.
 */
export const PYSAE_API_URL = "https://pysae.com/api/v2/groups";
export type PysaeFeedConfig = { group: string; operator: string; routeAliases: Readonly<Record<string, string>> };
export const PYSAE_FEEDS: readonly PysaeFeedConfig[] = [
	{ group: "transports-faure-28bi", operator: "CARS_FAURE", routeAliases: {} },
	{ group: "cars-faure-tcl", operator: "CARS_FAURE", routeAliases: { N81: "N181", "750": "JD950" } },
];
/**
 * Intervalle de relevé des flux Pysae, trois fois plus serré que celui de SIRI Lite : chaque relevé
 * republie les feeds (cf. `usePysaeFeeds`).
 */
export const PYSAE_REFRESH_INTERVAL = Temporal.Duration.from({ seconds: 10 }).total("milliseconds");

/**
 * Écart toléré entre l'horaire théorique d'un arrêt selon Pysae et selon TCL pour y voir le même
 * passage. Les deux GTFS ne sont pas de la même version : à une minute ou deux près, c'est le même
 * horaire ; au-delà, c'est une autre course.
 */
export const PYSAE_MATCH_TOLERANCE = Temporal.Duration.from({ minutes: 2 }).total("seconds");
/**
 * Écart toléré, une fois la course retrouvée, pour y rattacher ses autres arrêts : passé un arrêt que
 * seule une version dessert, tout le reste de la course peut se décaler de plusieurs minutes.
 */
export const PYSAE_DRIFT_TOLERANCE = Temporal.Duration.from({ minutes: 15 }).total("seconds");

/**
 * Distance, en kilomètres, en deçà de laquelle deux quais de même nom sont le même arrêt : Pysae
 * place parfois un terminus sur le quai d'en face de celui que TCL dessert.
 */
export const PYSAE_SIBLING_STOP_DISTANCE = 0.3;

/**
 * Durée pendant laquelle une course reste publiée après son dernier passage annoncé, et un véhicule
 * après sa dernière position. Pysae garde au feed toutes les courses de la journée, finies comprises.
 */
export const PYSAE_RETENTION = Temporal.Duration.from({ minutes: 10 }).total("seconds");
