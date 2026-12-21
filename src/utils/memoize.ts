/**
 * Retient ce qu'une fonction pure rend pour chaque chaîne. Tout s'oublie d'un bloc au-delà de `limit`
 * entrées : les textes amont changent d'un jour à l'autre, et rien ne doit s'accumuler. Ce qui est
 * rendu est partagé d'un appel à l'autre, et ne se modifie donc pas.
 */
export function memoize<T>(compute: (key: string) => T, limit = 5_000): (key: string) => T {
	const known = new Map<string, T>();

	return (key) => {
		const cached = known.get(key);
		if (cached !== undefined || known.has(key)) return cached as T;

		const value = compute(key);
		if (known.size >= limit) known.clear();
		known.set(key, value);
		return value;
	};
}
