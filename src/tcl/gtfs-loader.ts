import { parseGtfs } from "../gtfs/gtfs.js";
import { type LoadedGtfs, signatureOf } from "./tcl-gtfs.js";

const DOWNLOAD_TIMEOUT = 120_000;

/** Le processus de chargement du GTFS de TCL. Arguments : son adresse, puis les noms des lignes à détailler. */
const [url = "", ...lineNames] = process.argv.slice(2);

const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT) });
if (!response.ok) throw new Error(`Unable to fetch the TCL GTFS (HTTP ${response.status}).`);

const lines = new Set(lineNames);
const gtfs = parseGtfs(new Uint8Array(await response.arrayBuffer()), ({ name }) => lines.has(name));

const message: LoadedGtfs = { gtfs, signature: signatureOf(response) };
process.send?.(message, () => process.exit(0));
