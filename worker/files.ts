// Reading the worker's saved files. A file that isn't there is null; a file that couldn't be read, or that is
// damaged, is an error: treating either as "no file" would let the sync write over good data.

import { gunzipSync } from "node:zlib";
import { SafeError } from "../src/lib/safeError";

type StorageError = { message?: string; status?: number; statusCode?: string; code?: string };
/** The part of db.storage the worker uses, so tests can hand in their own. */
export type WorkerStorage = {
  from(bucket: string): {
    download(path: string): PromiseLike<{ data: Blob | null; error: StorageError | null }>;
    upload(path: string, body: Buffer, options: { contentType: string; upsert: boolean; cacheControl?: string }): PromiseLike<{ error: { message: string } | null }>;
  };
};

/** Storage's answer for an object that isn't there: HTTP 400 or 404 whose body says so itself
 *  ({ statusCode: "404", error: "not_found", message: "Object not found", code: "NoSuchKey" }). The status alone
 *  proves nothing: supabase-js fills statusCode with it when the body isn't storage's (a proxy's 404 page).
 *  Anything else (a refused key, a server error, no answer, a missing bucket) isn't "no file". */
export function isMissing(error: StorageError): boolean {
  if (error.status !== 400 && error.status !== 404) return false;
  return error.code === "NoSuchKey" || error.statusCode === "NoSuchKey" || /object not found/i.test(error.message || "");
}

/** The file's bytes, or null only when storage confirms there is no such file. Throws otherwise. */
export async function readFile(storage: WorkerStorage, bucket: string, path: string): Promise<Buffer | null> {
  const { data, error } = await storage.from(bucket).download(path);
  if (error && isMissing(error)) return null;
  if (error || !data) throw new SafeError(`Couldn't read ${path} (storage status ${error?.status ?? "none"}).`);
  return Buffer.from(await data.arrayBuffer());
}

/** A saved .json.gz file, or null when there is none. Throws when it can't be read or is damaged. */
export async function readJsonGz<T>(storage: WorkerStorage, path: string, bucket = "league-data"): Promise<T | null> {
  const buf = await readFile(storage, bucket, path);
  if (!buf) return null;
  try {
    // Storage may already have undone the gzip on the way out (load.ts).
    return JSON.parse((buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : buf).toString("utf8")) as T;
  } catch {
    // never the parser's own message: it quotes what it read
    throw new SafeError(`${path} is there but damaged (it couldn't be unpacked).`);
  }
}
