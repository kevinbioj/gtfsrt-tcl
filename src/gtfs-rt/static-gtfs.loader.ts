import { loadGtfs } from "./load-static-gtfs.js";
import type { LoaderMessage } from "./use-static-gtfs.js";

/**
 * Lit le GTFS statique dans un processus à part, le transmet au processus parent — ses grosses tables
 * en colonnes (cf. `PackedTables`) —, puis se termine (cf. `useStaticGtfs`). L'adresse du GTFS est son
 * seul argument.
 */
const url = process.argv[2] as string;
const loaded = await loadGtfs(url);

const message: LoaderMessage = loaded === undefined ? { ok: false, signature: null } : { ok: true, ...loaded };

process.send?.(message, () => process.exit(0));
