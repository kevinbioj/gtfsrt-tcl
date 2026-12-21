/**
 * Exécute `task` aussitôt, puis toutes les `interval` millisecondes, sans jamais chevaucher deux
 * exécutions : une exécution trop longue est suivie d'une pause d'un quart d'intervalle, qui ménage la
 * source. Un échec est signalé, et n'interrompt pas la suite. Se résout au bout de la première
 * exécution.
 */
export async function repeatEvery(interval: number, name: string, task: () => Promise<void>): Promise<void> {
	const startedAt = Date.now();
	try {
		await task();
	} catch (cause) {
		console.error(`✘ Unable to update ${name}, keeping the previous state.`, cause);
	}
	const elapsed = Date.now() - startedAt;
	setTimeout(() => void repeatEvery(interval, name, task), Math.max(interval - elapsed, interval / 4));
}
