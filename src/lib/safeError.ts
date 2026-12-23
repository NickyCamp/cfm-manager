/**
 * An error whose message we wrote and that's fine in a public log: no account names, tokens or anything EA sent back.
 * The sync worker's log prints the message of these (and of EaError) only: see logError in ea/syncReport.ts.
 */
export class SafeError extends Error {}
