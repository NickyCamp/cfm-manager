// A card's border and art: a settings file that can't be read isn't "no settings" (the change would reset them), and a
// removal storage refused isn't reported as done. Fakes only (tests/fixtures/discordWorld.ts and a made-up storage).
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { discordWorld, type Row } from "./fixtures/discordWorld";
import { logged } from "./fakeLeagues";
import { standInSupabaseUser } from "../src/lib/supabase/server";
import { getLeagueData } from "../src/lib/league/load";
import { DELETE as removeFrame, POST as addFrame } from "../src/app/api/leagues/[slug]/card-art/[playerId]/frame/route";
import { DELETE as removeArt } from "../src/app/api/leagues/[slug]/card-art/[playerId]/route";

afterEach(() => standInSupabaseUser(null));

async function world() {
  const w = discordWorld();
  await getLeagueData(w.slug);
  w.row().owner_id = "me";
  standInSupabaseUser({ auth: { getUser: async () => ({ data: { user: { id: "me" } } }) } });
  const files = new Map<string, string>([[`card-layouts/${w.slug}.json`, JSON.stringify({ 101: { ovr: false }, 102: { frame: false } })], [`card-art/${w.slug}/101.jpg`, "art"]]);
  const down = { read: false, remove: false };
  const boom = { message: "storage is down" };
  Object.assign(w.db.client, { storage: {
    getBucket: async () => ({ data: {}, error: null }),
    from: (bucket: string) => ({
      list: async (_dir: string, o: { search: string }) => (down.read ? { data: null, error: boom } : { data: files.has(`${bucket}/${o.search}`) ? [{ name: o.search }] : [], error: null }),
      download: async (p: string) => (down.read || !files.has(`${bucket}/${p}`) ? { data: null, error: boom } : { data: new Blob([files.get(`${bucket}/${p}`)!]), error: null }),
      upload: async (p: string, body: Blob | ArrayBuffer) => { files.set(`${bucket}/${p}`, body instanceof Blob ? await body.text() : "png"); return { error: null }; },
      remove: async (paths: string[]) => { if (down.remove) return { error: boom }; for (const p of paths) files.delete(`${bucket}/${p}`); return { error: null }; },
    }),
  } });
  const ctx = { params: Promise.resolve({ slug: w.slug, playerId: "101" }) };
  const layouts = () => JSON.parse(files.get(`card-layouts/${w.slug}.json`)!) as Record<string, Row>;
  const upload = () => {
    const form = new FormData();
    form.append("file", new File(["png"], "f.png", { type: "image/png" }));
    return addFrame(new Request("https://example.test/x", { method: "POST", body: form }), ctx);
  };
  const del = () => new Request("https://example.test/x", { method: "DELETE" });
  return { ...w, files, down, ctx, layouts, upload, del, frame: `card-art/${w.slug}/101.frame.png` };
}

test("border upload: an unread settings file changes nothing", async () => {
  const w = await world();
  w.down.read = true;
  const r = await logged(w.upload);
  assert.equal(r.result!.status, 502);
  assert.equal(w.files.has(w.frame), false);
  w.down.read = false;
  assert.equal((await w.upload())!.status, 200);
  // the card keeps its other settings
  assert.equal(w.layouts()["101"].ovr, false);
  assert.equal(w.layouts()["101"].customFrame, true);
});

test("border removal: an unread file or a refused removal is an error", async () => {
  const w = await world();
  await w.upload();
  for (const what of ["read", "remove"] as const) {
    w.down[what] = true;
    const r = await logged(() => removeFrame(w.del(), w.ctx));
    assert.equal(r.result!.status, 502, what);
    assert.equal(w.files.has(w.frame), true, what);
    assert.equal(w.layouts()["101"].customFrame, true, what);
    w.down[what] = false;
  }
  assert.equal((await removeFrame(w.del(), w.ctx))!.status, 200);
  assert.equal(w.files.has(w.frame), false);
  assert.equal(w.layouts()["101"].customFrame, undefined);
});

test("card art removal: a refused removal is an error", async () => {
  const w = await world();
  w.down.remove = true;
  const r = await logged(() => removeArt(w.del(), w.ctx));
  assert.equal(r.result!.status, 502);
  assert.match(r.log, /storage is down/);
  w.down.remove = false;
  assert.equal((await removeArt(w.del(), w.ctx))!.status, 200);
});
