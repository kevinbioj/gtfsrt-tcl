export const PORT = +(process.env.PORT ?? 3000);
export const REFRESH_INTERVAL = Temporal.Duration.from({ seconds: 20 }).total("milliseconds");
export const SIRI_LITE_API_URL = "https://data.grandlyon.com/siri-lite/2.0";
export const SWEEP_THRESHOLD = Temporal.Duration.from({ minutes: 10 }).total("milliseconds");

/**
 * Identifiants de l'API SIRI Lite du Grand Lyon (« utilisateur:mot de passe »), pour les courses, les
 * positions et les infos trafic. Lus à l'usage plutôt qu'à l'import : `pnpm build:graph` et le worker
 * de chargement du GTFS importent ce module sans en avoir besoin (cf. `siriLiteAuthorization`).
 */
export function siriLiteAuthorization(): string {
	const credentials = process.env.API_CREDENTIALS;
	if (credentials === undefined) {
		throw new Error("Environment variable 'API_CREDENTIALS' must be set!");
	}
	return `Basic ${btoa(credentials)}`;
}

// ---

/**
 * Le GTFS statique de TCL : les modifications et les infos trafic s'y rapportent — lignes, sens,
 * tracés, arrêts, horaires. Ses identifiants sont ceux du temps réel SIRI Lite.
 */
export const STATIC_GTFS_URL = process.env.STATIC_GTFS_URL ?? "https://gtfs.bus-tracker.fr/tcl.zip";
/**
 * Intervalle de vérification de fraîcheur du GTFS statique : une simple requête HEAD compare la
 * signature (ETag/Last-Modified) et ne déclenche un retéléchargement que si le fichier a changé.
 */
export const GTFS_CHECK_INTERVAL = Temporal.Duration.from({ minutes: 5 }).total("milliseconds");
/**
 * Plafond du tas du processus qui charge le GTFS : il lit les 195 Mo de `stop_times.txt` d'une traite,
 * et dépasse de loin le plafond par défaut le temps du chargement. Il se termine aussitôt après, et sa
 * mémoire avec lui (cf. `useStaticGtfs`).
 */
export const GTFS_LOADER_HEAP_MB = 3072;

/**
 * Marge autour du créneau théorique d'une course — de son départ à son arrivée — au-delà de laquelle
 * l'instant de référence ne la rattache à aucune journée de service (cf. `resolveServiceRun`).
 */
export const SERVICE_RUN_MARGIN = Temporal.Duration.from({ hours: 2 }).total("seconds");

/**
 * Fenêtre glissante des trip updates reconstruits depuis l'horaire théorique : toute course qui n'a
 * pas fini de circuler et part dans les vingt-quatre heures y annonce ses arrêts supprimés ou son
 * annulation. Le soir, elle porte donc déjà les courses du lendemain.
 */
export const TRIP_UPDATES_HORIZON = Temporal.Duration.from({ hours: 24 }).total("seconds");
/** Même fenêtre glissante pour les modifications de course, sur les sept jours à venir. */
export const TRIP_MODIFICATIONS_HORIZON = Temporal.Duration.from({ hours: 7 * 24 }).total("seconds");
/**
 * Durée pendant laquelle une course arrivée à son terminus garde, dans les deux fenêtres, ses arrêts
 * supprimés, son annulation et sa modification : le consommateur qui relit le feed juste après la fin
 * de la course doit encore y trouver ce qui l'a touchée.
 */
export const FINISHED_TRIP_RETENTION = Temporal.Duration.from({ hours: 1 }).total("seconds");

/**
 * Intervalle de réindexation des modifications et des infos trafic : leurs périodes basculent avec
 * l'heure (travaux de nuit, dépublication), et ce qui vaut doit suivre sans attendre une saisie.
 */
export const REINDEX_INTERVAL = Temporal.Duration.from({ minutes: 1 }).total("milliseconds");

/**
 * Alimentation des infos trafic : le Situation Exchange de SIRI Lite (cf. `siriSituationExchange`).
 * `SERVICE_ALERTS=off` la coupe — seules restent alors les infos trafic créées à la main.
 */
export const SERVICE_ALERTS_ENABLED = process.env.SERVICE_ALERTS !== "off";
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

/**
 * Les pictogrammes des lignes, que l'interface de gestion affiche : un SVG par `route_id`, tiré de la
 * carte interactive de TCL par `pnpm fetch:cartridges` et versionné dans le dépôt. Relatif au dossier
 * de lancement, comme `ADMIN_UI_DIR`.
 */
export const LINE_CARTRIDGES_DIR = "assets/line-cartridges";

/**
 * Base des modifications, des infos trafic et des arrêts provisoires, saisis dans l'interface
 * d'administration. Elle est rangée dans `.cache`, monté en volume — SQLite y pose aussi ses fichiers
 * `-wal` et `-shm`, qu'un montage fichier par fichier ne couvrirait pas.
 */
export const DETOURS_DB_PATH = ".cache/detours.sqlite";

/**
 * Base de l'historique des voitures : chaque journée de service telle que le GTFS la prévoyait, et ce
 * qu'il est advenu de chacune de ses courses (cf. `useServiceHistory`). Rien ne s'en efface. Rangée
 * dans `.cache` comme celle des modifications, pour la même raison ; une base à part, parce qu'elle
 * ne fait que grossir et que rien de ce qui se saisit n'en dépend.
 */
export const HISTORY_DB_PATH = ".cache/history.sqlite";
/**
 * Intervalle minimal entre deux réécritures du dernier relevé d'un véhicule sur une course : la base
 * n'a pas à suivre chaque relevé des positions, la minute suffit à dater une course (cf.
 * `useServiceHistory`). Le relevé qui suit le départ théorique s'écrit toujours, lui : c'est lui qui
 * prouve qu'elle est partie.
 */
export const HISTORY_WRITE_INTERVAL = Temporal.Duration.from({ minutes: 1 }).total("seconds");
/**
 * Fraîcheur au-delà de laquelle un véhicule ne réalise plus la course « en ce moment » : trois relevés
 * de SIRI Lite manqués (cf. {@link REFRESH_INTERVAL}).
 */
export const HISTORY_LIVE_WINDOW = Temporal.Duration.from({ seconds: 60 }).total("seconds");
/**
 * Âge au-delà duquel une position n'apprend plus rien à l'historique : SIRI Lite et Pysae gardent au
 * feed, dix minutes durant, un véhicule qu'ils ne relèvent plus (cf. `useRealtimeStore`,
 * `PYSAE_RETENTION`). Il n'est plus sur sa course pour autant.
 */
export const HISTORY_POSITION_MAX_AGE = Temporal.Duration.from({ minutes: 2 }).total("seconds");
/**
 * Écart à l'horaire théorique au-delà duquel un véhicule publié sur une course n'en dit plus rien :
 * avant, il ne l'attend pas encore ; après, il n'y est resté que parce que la source le garde. Large,
 * pour couvrir les gros retards.
 */
export const HISTORY_OBSERVATION_SLACK = Temporal.Duration.from({ hours: 1 }).total("seconds");
/**
 * Silence au-delà duquel le suivi d'un véhicule n'est plus continu : les arrêts qu'il a franchis entre
 * deux relevés aussi espacés ne se datent pas — une source figée qui reprend les daterait tous de
 * l'instant où elle le relâche (cf. `useServiceHistory`). Un peu plus de trois relevés de SIRI Lite.
 */
export const HISTORY_PASSAGE_GAP = Temporal.Duration.from({ seconds: 70 }).total("seconds");
/**
 * Nombre d'arrêts franchis d'un relevé à l'autre au-delà duquel on ne les date pas non plus : vingt
 * secondes n'en laissent franchir que deux ou trois, davantage trahit un véhicule figé que la source a
 * continué de réhorodater.
 */
export const HISTORY_PASSAGE_JUMP = 4;
/**
 * Écart à l'horaire théorique au-delà duquel un horaire annoncé est du temps réel, en secondes (cf.
 * `deviatesFromSchedule`) : la marge couvre une source qui n'arrondit pas comme le GTFS.
 */
export const HISTORY_DEVIATION_TOLERANCE = 60;

/**
 * Identifiants de l'interface d'administration. Sans eux, l'interface n'est PAS montée du tout : une
 * page ouverte vaudrait moins qu'une page absente, et un mot de passe par défaut encore moins.
 */
export const ADMIN_USERNAME = process.env.ADMIN_USERNAME;
export const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

/**
 * Écart, en kilomètres, au-delà duquel le point de départ d'un tracé de déviation est SIGNALÉ comme
 * éloigné de l'itinéraire qu'il quitte. Ce n'est pas un refus : le tracé est publié quoi qu'il
 * arrive — une déviation sans tracé est bien pire qu'une déviation au raccord approximatif, et le
 * dessinateur voit le résultat dans l'éditeur. Le journal se contente donc de le mentionner.
 */
export const MAX_DETOUR_JUNCTION_OFFSET = 0.2;

/**
 * Écart, en kilomètres, en deçà duquel on considère qu'un tracé de déviation a REJOINT l'itinéraire
 * d'origine — et donc que la course le reprend au-delà (cf. `DetourSegment.terminus`).
 */
export const DETOUR_REJOIN_OFFSET = 0.05;

/**
 * Graphe routier tiré d'OpenStreetMap, dont l'éditeur de déviations se sert pour accrocher un tracé
 * aux rues. Il est rangé dans `.cache`, monté en volume, et se construit à la main — `pnpm
 * build:graph` — à partir d'un extrait `.osm.pbf` qui, lui, ne vit pas dans le dépôt.
 *
 * Son ABSENCE est un état normal : l'éditeur retombe alors sur le seul dessin libre, et le reste du
 * producteur l'ignore complètement.
 */
export const ROAD_GRAPH_PATH = ".cache/road-graph.bin";

/**
 * Écart maximal, en kilomètres, entre un point cliqué et la rue sur laquelle on l'accroche. Au-delà,
 * on refuse plutôt que d'accrocher au hasard.
 */
export const ROAD_SNAP_RADIUS = 0.15;

/**
 * Nombre de nœuds que la recherche d'itinéraire s'autorise à développer avant d'abandonner : au-delà,
 * les deux points ne communiquent pas, et mieux vaut le dire tout de suite que faire attendre l'éditeur.
 */
export const ROAD_ROUTING_MAX_EXPANSIONS = 200_000;

/**
 * L'interface d'administration, telle que `pnpm --filter web build` la construit — relative au dossier
 * de lancement, la racine du dépôt comme celle de l'image.
 */
export const ADMIN_UI_DIR = "dist/admin-ui";
