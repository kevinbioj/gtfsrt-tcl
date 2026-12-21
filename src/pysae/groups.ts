/** Un groupe Pysae, et l'opérateur qui fait rouler ses véhicules, quel que soit le titulaire du lot. */
export type PysaeGroup = {
	name: string;
	operator: string;
	/** Nom d'une ligne chez Pysae → chez TCL, quand le préfixe « JD » ne suffit pas à la retrouver. */
	lineAliases: Readonly<Record<string, string>>;
};

/**
 * Les groupes des lignes que Cars Faure exploite en sous-traitance — 130, 139, 212, 213, N181 et des
 * lignes scolaires. SIRI Lite les connaît, mais sans le moindre horaire temps réel ni la moindre
 * position : c'est Pysae, l'outil d'exploitation du sous-traitant, qui suit ses véhicules.
 */
export const PYSAE_GROUPS: readonly PysaeGroup[] = [
	{ name: "transports-faure-28bi", operator: "CARS_FAURE", lineAliases: {} },
	{ name: "cars-faure-tcl", operator: "CARS_FAURE", lineAliases: { N81: "N181", "750": "JD950" } },
];

/**
 * Les noms que peut porter chez TCL une ligne de Pysae. Les lignes scolaires y perdent parfois leur
 * préfixe : « 767 » pour « JD767 ».
 */
export function tclLineNames({ lineAliases }: PysaeGroup, pysaeName: string): string[] {
	const alias = lineAliases[pysaeName];
	return alias !== undefined ? [alias] : [pysaeName, `JD${pysaeName}`];
}
