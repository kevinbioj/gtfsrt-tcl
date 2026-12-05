/**
 * Un `trip_id` de TCL : « 901_C1A-0397M_00101002 ». Le premier bloc est un code de ligne, le deuxième
 * l'habillage — le groupe de lignes qui partagent ses voitures (« C1A », « T7 » pour T3 et T7), puis le
 * code du service (« 0397M ») —, et le dernier porte le numéro de la voiture (« 001 ») puis le rang de
 * la course (« 01002 »). C'est la lecture de Bus Tracker (cf. `getVoitureNumber` de sa configuration
 * lyonnaise).
 *
 * Les courses dont l'identifiant ne s'écrit pas ainsi — lignes 2xxx et 3xxx, versions datées de C —
 * n'ont pas de voiture lisible.
 */
const TRIP_ID_PATTERN = /^\d+_([^_]+)-[^_-]+_(\d{3})\d{5}$/;

/**
 * La voiture d'une course, telle que l'historique la range (cf. `useServiceHistory`) : le groupe de
 * lignes de son habillage et son numéro sur deux chiffres au moins, « T7:08 ». Le groupe, et non
 * l'habillage entier : les courses d'après minuit relèvent de l'habillage de la veille, et se rangent
 * ainsi avec la voiture de même numéro du jour. `undefined` pour une course sans voiture lisible.
 */
export function voitureOf(tripId: string): string | undefined {
	const match = TRIP_ID_PATTERN.exec(tripId);
	if (match === null) return undefined;
	const [, group, number] = match;
	return `${group}:${String(Number(number)).padStart(2, "0")}`;
}
