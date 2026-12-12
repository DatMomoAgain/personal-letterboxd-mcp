import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { inMemoryStore, normalizeMemory, STANDING_LIMITS } from "../src/memory.ts";
import type { RatingsCache } from "../src/ratings.ts";
import { MAX_INSTRUCTIONS, NO_DATA_MESSAGE, type Services, WRITING_TOOLS, buildServer, serverInstructions } from "../src/server.ts";
import { GUIDES, guideBody } from "../src/skills.ts";
import type { Dataset } from "../src/types.ts";
import { fixture } from "./fixture.ts";

async function connect(data: Dataset | null, memory = inMemoryStore(), services: Services = {}) {
  const server = await buildServer(data, memory, services);
  const client = new Client({ name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const text = (res: unknown) => (res as { content: { type: string; text: string }[] }).content[0].text;

/** Calls a tool; body is the parsed JSON, or the error text. */
const caller = (client: Client) => async (name: string, args: Record<string, unknown> = {}) => {
  const res = await client.callTool({ name, arguments: args });
  return { res, body: res.isError ? text(res) : JSON.parse(text(res)) };
};

describe("buildServer", () => {
  it("lists the read-only and writing tools; every write needs the user's yes", async () => {
    const client = await connect(fixture());
    const { tools } = await client.listTools();
    const readOnly = [
      "check_films",
      "find_film",
      "get_guide",
      "get_memory",
      "get_reviews",
      "get_taste_summary",
      "get_watched",
      "get_watchlist",
      "list_title_notes",
    ];
    expect(tools.map((t) => t.name).sort()).toEqual([...readOnly, ...WRITING_TOOLS].sort());
    for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(readOnly.includes(t.name));
    for (const name of ["delete_taste_note", "remove_from_watch_next", "set_standing_instruction"]) {
      expect(tools.find((t) => t.name === name)?.annotations?.destructiveHint).toBe(true);
    }
    // The user approves every write: each writing tool says so, and so do the instructions.
    for (const t of tools.filter((t) => (WRITING_TOOLS as readonly string[]).includes(t.name))) {
      expect(t.description).toMatch(/user (confirms|agrees)|they (confirm|agree)/);
    }
    const instructions = client.getInstructions() ?? "";
    expect(instructions.replace(/\s+/g, " ")).toContain(
      `Never call ${WRITING_TOOLS.slice(0, -1).join(", ")} or ${WRITING_TOOLS.at(-1)} without the user's yes`,
    );
    // Old tool and field names: nothing should still point Claude at them.
    const everything = [instructions, ...tools.map((t) => t.description ?? ""), ...Object.values(GUIDES)].join("\n");
    for (const old of [
      "has_seen",
      "get_diary",
      "remember",
      "forget",
      "update_note",
      "save_overview",
      "save_picks",
      "update_pick",
      "remove_picks",
      "claudeNote",
      "pickedBecause",
      "hasClaudeNote",
    ]) {
      expect(everything).not.toMatch(new RegExp(`\\b${old}\\b`));
    }
    expect(everything).not.toMatch(/\):\S/); // no missing space after a closing bracket and colon
  });

  it("instructions stay short enough to reach Claude whole, with the most standing instructions allowed", () => {
    const most = Array.from({ length: STANDING_LIMITS.count }, (_, i) => ({
      id: `s${i + 1}`,
      text: "x".repeat(Math.floor(STANDING_LIMITS.total / STANDING_LIMITS.count)),
      createdAt: "",
      updatedAt: "",
    }));
    expect(serverInstructions().length).toBeLessThan(2600);
    expect(serverInstructions(most).length).toBeLessThan(MAX_INSTRUCTIONS);
    // Every term the tools use is explained.
    for (const term of ["Taste notes", "Taste overview", "Watch next", "watchNextReason", "Title note", "dontRecommend", "Standing instructions"]) {
      expect(serverInstructions()).toContain(term);
    }
  });

  it("standing instructions: added, changed and deleted with the user's yes, and sent with the instructions", async () => {
    const memory = inMemoryStore();
    const call = caller(await connect(fixture(), memory));
    expect((await call("set_standing_instruction", { text: "No spoilers during a watch." })).body).toEqual({
      standingInstructions: [{ id: "s1", text: "No spoilers during a watch." }],
    });
    await call("set_standing_instruction", { text: "Say ratings out of 5." });
    await call("set_standing_instruction", { id: "s1", text: "No spoilers past where I am." });
    expect((await call("set_standing_instruction", { id: "s9", text: "x" })).res.isError).toBe(true);
    expect((await call("set_standing_instruction", { text: null })).res.isError).toBe(true);
    await call("set_standing_instruction", { id: "s2", text: null });
    expect(memory.current.standing?.map((s) => [s.id, s.text])).toEqual([["s1", "No spoilers past where I am."]]);
    expect((await call("get_memory")).body.standingInstructions).toEqual([{ id: "s1", text: "No spoilers past where I am." }]);

    // Over the total length: refused, nothing saved.
    const long = "y".repeat(STANDING_LIMITS.chars);
    for (let i = 0; i < 3; i++) await call("set_standing_instruction", { text: long });
    expect((await call("set_standing_instruction", { text: long })).body).toMatch(/at most 1200 characters/);
    expect(memory.current.standing).toHaveLength(4);

    // The next chat's server carries them in its instructions, near the top.
    const next = await connect(fixture(), memory);
    const instructions = next.getInstructions() ?? "";
    expect(instructions).toContain("STANDING INSTRUCTIONS");
    expect(instructions.indexOf("No spoilers past where I am.")).toBeLessThan(instructions.indexOf("TERMS"));
  });

  it("skills: the three guides are served over the Skills extension and through get_guide", async () => {
    const client = await connect(fixture());
    for (const name of Object.keys(GUIDES)) {
      const res = await client.readResource({ uri: `skill://${name}/SKILL.md` });
      expect((res.contents[0] as { text: string }).text).toBe(GUIDES[name as keyof typeof GUIDES]);
      const viaTool = await client.callTool({ name: "get_guide", arguments: { name } });
      expect(text(viaTool)).toBe(guideBody(name as keyof typeof GUIDES));
      expect(text(viaTool)).not.toMatch(/^---/);
    }
    // The judging-taste guide is the full count, counter-examples included.
    expect(GUIDES["judging-taste"]).toMatch(/brief: true/);
    expect(GUIDES["judging-taste"]).toMatch(/undercut/);
  });

  it("title records: don't-recommend and title notes for any title, in check_films and list_title_notes, not get_memory", async () => {
    const memory = inMemoryStore();
    const call = caller(await connect(fixture(), memory));

    expect((await call("set_dont_recommend", { entries: [{ title: "Barry", reason: "x" }] })).res.isError).toBe(true); // no id
    const set = await call("set_dont_recommend", {
      entries: [
        { title: "Barry", year: 2018, imdbId: "tt5348176", reason: "dropped in season 1" },
        { title: "Se7en", year: 1996, imdbId: "tt0114369", reason: "seen it, not again" },
      ],
    });
    // The reply says which titles are logged on Letterboxd (Se7en is, a year off), and links them for exact joins.
    expect(set.body).toEqual([
      { imdbId: "tt5348176", title: "Barry (2018)", dontRecommend: "added", letterboxd: "not logged on Letterboxd" },
      { imdbId: "tt0114369", title: "Se7en (1996)", dontRecommend: "added", letterboxd: "logged: Se7en (1995)" },
    ]);
    expect(memory.current.titles?.tt0114369.letterboxdUri).toMatch(/^https:\/\/boxd\.it\//);
    expect(memory.current.titles?.tt5348176.letterboxdUri).toBeUndefined();

    // A changed reason keeps when it was added.
    const addedAt = memory.current.titles?.tt5348176.dontRecommend?.addedAt;
    expect((await call("set_dont_recommend", { entries: [{ title: "Barry", year: 2018, imdbId: "tt5348176", reason: "female lead" }] })).body[0].dontRecommend).toBe("reason changed");
    expect(memory.current.titles?.tt5348176.dontRecommend).toEqual({ reason: "female lead", addedAt });

    // One title note per title: saving again replaces it and keeps the old text as the previous version.
    expect((await call("save_title_note", { title: "Heat", year: 1995, imdbId: "tt0113277", note: "Loved the bank heist." })).body).toMatchObject({
      titleNote: "saved",
      letterboxd: "logged: Heat (1995)",
    });
    expect((await call("save_title_note", { title: "Heat", year: 1995, imdbId: "tt0113277", note: "Loved the heist; the rest dragged." })).body.titleNote).toMatch(/^replaced/);
    expect(memory.current.titles?.tt0113277).toMatchObject({
      note: { text: "Loved the heist; the rest dragged." },
      previousNote: { text: "Loved the bank heist." },
    });
    await call("save_title_note", { title: "Hannibal", year: 2013, imdbId: "tt2243973", note: "Series, loved it." });

    // check_films: everything about each title in one place, by title (a year off) or by IMDb id.
    const checked = (
      await call("check_films", {
        films: [{ title: "barry", year: 2019 }, { title: "Se7en" }, { title: "Heat" }, { title: "Hannibal TV", imdbId: "tt2243973" }, { title: "Ran" }],
      })
    ).body;
    expect(checked[0]).toMatchObject({ query: "barry", matches: [], dontRecommend: { reason: "female lead" }, recordImdbId: "tt5348176" });
    expect(checked[1]).toMatchObject({ exactMatch: true, dontRecommend: { reason: "seen it, not again" } });
    expect(checked[1].matches[0]).toMatchObject({ name: "Se7en", watched: true });
    expect(checked[2]).toMatchObject({ titleNote: { text: "Loved the heist; the rest dragged.", updatedOn: expect.any(String) } });
    expect(checked[2].dontRecommend).toBeUndefined();
    expect(checked[3]).toMatchObject({ imdbId: "tt2243973", matches: [], titleNote: { text: "Series, loved it." } });
    expect(checked[4]).toEqual({ query: "Ran", exactMatch: false, matches: [] });
    expect((await call("check_films", { films: [{ title: "Barry", year: 2010 }] })).body[0].dontRecommend).toBeUndefined();

    // list_title_notes: every note at once, newest first, with their rating where logged.
    const listed = (await call("list_title_notes")).body;
    expect(listed.total).toBe(2);
    const byId = (id: string) => listed.items.find((n: { imdbId: string }) => n.imdbId === id);
    expect(byId("tt2243973")).toMatchObject({ title: "Hannibal", titleNote: "Series, loved it.", letterboxd: "not logged" });
    expect(byId("tt0113277")).toMatchObject({ title: "Heat", letterboxd: { rating: null, liked: true } });

    // get_watched marks films with a note; get_memory carries none of it.
    const watchedFilms = (await call("get_watched")).body.items;
    expect(watchedFilms.filter((f: { hasTitleNote?: boolean }) => f.hasTitleNote).map((f: { name: string }) => f.name)).toEqual(["Heat"]);
    const got = (await call("get_memory")).body;
    expect(got.titles).toBeUndefined();
    expect(JSON.stringify(got)).not.toContain("Loved the heist");

    // Clearing: null takes a title off don't-recommend, or deletes its note; an empty record disappears.
    expect((await call("set_dont_recommend", { entries: [{ title: "Barry", imdbId: "tt5348176", reason: null }] })).body[0].dontRecommend).toBe("taken off");
    expect(memory.current.titles?.tt5348176).toBeUndefined();
    await call("save_title_note", { title: "Heat", imdbId: "tt0113277", note: null });
    expect(memory.current.titles?.tt0113277).toBeUndefined();
    expect((await call("save_title_note", { title: "Heat", imdbId: "tt0113277", note: null })).res.isError).toBe(true);
  });

  it("check_films: an unlogged watch next film carries its reason on the result; works before any upload", async () => {
    const memory = inMemoryStore({
      notes: [],
      overview: null,
      picks: { items: [{ title: "Thief", year: 1981, imdbId: "tt0083190", why: "Mann's first" }], updatedAt: "2026-11-01T00:00:00.000Z" },
      titles: { tt2243973: { title: "Hannibal", year: 2013, note: { text: "Series, loved it.", updatedAt: "2026-11-20T00:00:00.000Z" } } },
    });
    const withData = await connect(fixture(), memory);
    const body = JSON.parse(text(await withData.callTool({ name: "check_films", arguments: { films: [{ title: "Thief", year: 1981 }] } })));
    expect(body[0]).toMatchObject({ matches: [], watchNextReason: "Mann's first", onWatchNext: true });

    const noData = await connect(null, memory);
    const early = JSON.parse(text(await noData.callTool({ name: "check_films", arguments: { films: [{ title: "Hannibal" }] } })));
    expect(early[0]).toMatchObject({ matches: [], titleNote: { text: "Series, loved it." } });
  });

  it("converts the old don't-recommend list into title records, and links titles logged since", async () => {
    const memory = inMemoryStore(
      normalizeMemory({
        notes: [],
        overview: null,
        picks: null,
        dontRecommend: [
          { title: "RRR", year: 2022, imdbId: "tt8178634", reason: "didn't like it", addedAt: "2026-11-21T00:00:00.000Z" },
          { title: "Heat", year: 1995, imdbId: "tt0113277", reason: "seen it", addedAt: "2026-11-21T00:00:00.000Z" },
        ],
      }),
    );
    expect(memory.current.titles?.tt8178634).toEqual({
      title: "RRR",
      year: 2022,
      dontRecommend: { reason: "didn't like it", addedAt: "2026-11-21T00:00:00.000Z" },
    });
    expect(memory.current).not.toHaveProperty("dontRecommend");
    // get_memory (every chat's first call) links Heat to the logged film, and saves that.
    const client = await connect(fixture(), memory);
    await client.callTool({ name: "get_memory", arguments: {} });
    expect(memory.current.titles?.tt0113277.letterboxdUri).toMatch(/^https:\/\/boxd\.it\//);
    expect(memory.current.titles?.tt8178634.letterboxdUri).toBeUndefined();
  });

  it("memory: taste notes, overview and watch next round-trip", async () => {
    const memory = inMemoryStore();
    const call = caller(await connect(fixture(), memory));

    expect((await call("add_taste_note", { note: "  2.5 means average  " })).body).toMatchObject({ id: "n1", text: "2.5 means average" });
    expect((await call("add_taste_note", { note: "Pacing matters" })).body.id).toBe("n2");
    await call("update_taste_note", { id: "n2", note: "Pacing matters a lot" });
    await call("delete_taste_note", { id: "n1" });
    expect((await call("delete_taste_note", { id: "n9" })).res.isError).toBe(true);
    await call("save_taste_overview", { text: "You love spectacle." });
    const long = "A frontiersman left for dead crawls back across the wilderness to find his son's killer. Brutal and raw.";
    await call("add_to_watch_next", {
      films: [{ title: "Thief", year: 1981, imdbId: "tt0083190", reason: "Pacing" }, { title: "Ran", imdbId: "tt0089881", reason: long }],
    });

    const got = (await call("get_memory")).body;
    expect(got.tasteNotes.map((n: { id: string; text: string }) => [n.id, n.text])).toEqual([["n2", "Pacing matters a lot"]]);
    expect(got.tasteOverview.text).toBe("You love spectacle.");
    // The list comes with each film's first sentence; fullReasons gives the whole text.
    expect(got.watchNext.films).toEqual([
      { title: "Thief", year: 1981, imdbId: "tt0083190", reason: "Pacing", addedOn: expect.any(String) },
      { title: "Ran", year: null, imdbId: "tt0089881", reason: "A frontiersman left for dead crawls back across the wilderness to find his son's killer.", addedOn: expect.any(String) },
    ]);
    expect((await call("get_memory", { fullReasons: true })).body.watchNext.films[1].reason).toBe(long);
    // A new note never reuses a deleted id.
    expect((await call("add_taste_note", { note: "x" })).body.id).toBe("n3");
  });

  it("watch next: adds go on top, a re-added film moves up, seen films are left out unless it's a rewatch", async () => {
    const memory = inMemoryStore();
    const call = caller(await connect(fixture(), memory));
    const list = () => memory.current.picks?.items.map((p) => [p.title, p.why]);

    await call("add_to_watch_next", {
      films: [{ title: "Thief", year: 1981, imdbId: "tt0083190", reason: "a" }, { title: "Ran", year: 1985, imdbId: "tt0089881", reason: "b" }],
    });
    // Heat (1995) is watched in the fixture, so it's left out; Ran was already on the list and moves up.
    const second = await call("add_to_watch_next", {
      films: [
        { title: "Heat", year: 1995, imdbId: "tt0113277", reason: "c" },
        { title: "Sorcerer", year: 1977, imdbId: "tt0076740", reason: "d" },
        { title: "Ran", year: 1985, imdbId: "tt0089881", reason: "b2" },
      ],
    });
    expect(second.body).toMatchObject({ saved: 2, onList: 3, leftOutAlreadySeen: ["Heat (1995)"] });
    expect(list()).toEqual([["Sorcerer", "d"], ["Ran", "b2"], ["Thief", "a"]]);

    // A rewatch stays on the list until a newer diary entry shows up.
    expect((await call("add_to_watch_next", { films: [{ title: "Se7en", year: 1995, imdbId: "tt0114369", reason: "again", rewatch: true }] })).body.saved).toBe(1);
    expect(memory.current.picks?.items[0]).toMatchObject({ title: "Se7en", rewatch: true });
    expect((await call("get_memory")).body.watchNext.films[0]).toMatchObject({ title: "Se7en", rewatch: true });

    // Editing keeps the film's place and changes only what's passed.
    await call("update_watch_next", { imdbId: "tt0083190", reason: "a2" });
    expect(memory.current.picks?.items[3]).toEqual({ title: "Thief", year: 1981, imdbId: "tt0083190", why: "a2", addedAt: expect.any(String) });
    // A film they'd already watched was never on the list, so it isn't a past pick either.
    expect(memory.current.pastPicks ?? []).toEqual([]);
    expect((await call("update_watch_next", { imdbId: "tt0083190" })).res.isError).toBe(true); // nothing to change
    expect((await call("update_watch_next", { imdbId: "tt0000001", reason: "x" })).res.isError).toBe(true); // not on the list

    const removed = await call("remove_from_watch_next", { imdbIds: ["tt0089881", "tt0000001"] });
    expect(removed.body).toEqual({ removed: ["tt0089881"], notOnList: ["tt0000001"], onList: 3 });
    expect(list()).toEqual([["Se7en", "again"], ["Sorcerer", "d"], ["Thief", "a2"]]);
    expect((await call("remove_from_watch_next", { imdbIds: ["tt0000001"] })).res.isError).toBe(true);
  });

  it("get_memory moves watch next films they've since watched to past picks, keeping their reasons", async () => {
    const heat = { title: "Heat", year: 1995, imdbId: "tt0113277", why: "watched since it was added", addedAt: "2026-11-02T10:00:00.000Z" };
    const thief = { title: "Thief", year: 1981, imdbId: "tt0083190", why: "still to watch" };
    // Se7en as a rewatch added before its 2025-09-10 diary entry: watched again since. Paddington 2 added after its last entry: still to watch.
    const se7en = { title: "Se7en", year: 1995, imdbId: "tt0114369", why: "again", addedAt: "2025-09-01T00:00:00.000Z", rewatch: true as const };
    const padd = { title: "Paddington 2", year: 2017, imdbId: "tt4468740", why: "comfort", addedAt: "2025-12-01T00:00:00.000Z", rewatch: true as const };
    const memory = inMemoryStore({ notes: [], overview: null, picks: { items: [heat, thief, se7en, padd], updatedAt: "2026-11-01T00:00:00.000Z" } });
    const client = await connect(fixture(), memory);
    const call = caller(client);
    const got = (await call("get_memory")).body;
    expect(got.watchNext.films.map((f: { title: string }) => f.title)).toEqual(["Thief", "Paddington 2"]);
    expect(got.pastPicks).toBeUndefined(); // kept out of get_memory; they show up as watchNextReason instead
    expect(memory.current.picks).toEqual({ items: [thief, padd], updatedAt: "2026-11-01T00:00:00.000Z" });
    expect(memory.current.pastPicks?.map((p) => p.title)).toEqual(["Heat", "Se7en"]);

    // Its reason now comes with the film wherever Claude looks it up.
    const seen = (await call("check_films", { films: [{ title: "Heat", year: 1995 }, { title: "Amélie" }] })).body;
    expect(seen[0].matches[0]).toMatchObject({ name: "Heat", watchNextReason: "watched since it was added", addedToWatchNextOn: "2026-11-02" });
    expect(seen[1].matches[0].watchNextReason).toBeUndefined();
    const watchedFilms = (await call("get_watched")).body.items;
    expect(watchedFilms.filter((f: { watchNextReason?: string }) => f.watchNextReason).map((f: { name: string }) => f.name).sort()).toEqual([
      "Heat",
      "Paddington 2",
      "Se7en",
    ]);

    // A second get_memory doesn't duplicate anything.
    await call("get_memory");
    expect(memory.current.pastPicks).toHaveLength(2);
  });

  it("taste notes carry a title, topic and example films; examples can be added and removed one by one", async () => {
    const memory = inMemoryStore();
    const call = caller(await connect(fixture(), memory));

    await call("add_taste_note", {
      note: "Needs a person at the centre.",
      title: "Documentaries",
      topic: "formats",
      examples: [{ title: "Senna", year: 2010, verdict: "liked" }, { title: "Fyre", why: "end dragged" }],
    });
    expect(memory.current.notes[0]).toMatchObject({
      title: "Documentaries",
      topic: "formats",
      examples: [{ title: "Senna", year: 2010, verdict: "liked" }, { title: "Fyre", year: null, why: "end dragged" }],
    });

    // One film at a time: added at the end, a film already there replaced, others removed by title.
    const edited = await call("update_taste_note", {
      id: "n1",
      addExamples: [{ title: "Dear Zachary", verdict: "liked" }, { title: "senna", year: 2010, verdict: "mixed" }],
      removeExamples: ["FYRE"],
    });
    expect(edited.body).toEqual({ updated: "n1", examples: ["Dear Zachary", "senna"] });
    expect(memory.current.notes[0]).toMatchObject({ text: "Needs a person at the centre.", title: "Documentaries", topic: "formats" });

    expect((await call("update_taste_note", { id: "n1", examples: [], addExamples: [{ title: "x" }] })).res.isError).toBe(true);
    const many = Array.from({ length: 11 }, (_, i) => ({ title: `Film ${i}` }));
    expect((await call("update_taste_note", { id: "n1", addExamples: many })).body).toMatch(/at most 12 examples/);
    expect(memory.current.notes[0].examples).toHaveLength(2);

    await call("update_taste_note", { id: "n1", examples: [{ title: "Dear Zachary", verdict: "liked" }] });
    expect(memory.current.notes[0].examples).toEqual([{ title: "Dear Zachary", year: null, verdict: "liked" }]);
    await call("update_taste_note", { id: "n1", topic: null });
    expect(memory.current.notes[0].topic).toBeUndefined();
    expect((await call("add_taste_note", { note: "x", topic: "not-a-topic" })).res.isError).toBe(true);
    expect((await call("update_taste_note", { id: "n9", note: "x" })).res.isError).toBe(true);
  });

  /** Fake TMDB + OMDb: The Revenant (2015, tt1663202) and Anora (released 2024-10-18, tt28607951); every request recorded. */
  function fakeServices() {
    const urls: URL[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      urls.push(url);
      if (url.host === "api.themoviedb.org") {
        if (url.pathname === "/3/search/multi") {
          return url.searchParams.get("query") === "Nope"
            ? Response.json({ results: [] })
            : Response.json({
                results: [
                  { id: 281957, media_type: "movie", title: "The Revenant", release_date: "2015-12-25", vote_count: 18000, overview: "A frontiersman." },
                  { id: 9, media_type: "movie", title: "The Revenant", release_date: "2009-10-01", vote_count: 40 },
                ],
              });
        }
        return Response.json({ imdb_id: "tt1663202" });
      }
      return url.searchParams.get("i") === "tt1663202"
        ? Response.json({ Response: "True", Title: "The Revenant", Year: "2015", Released: "08 Jan 2016", imdbRating: "8.0", imdbVotes: "923,415" })
        : Response.json({ Response: "False", Error: "Incorrect IMDb ID." });
    }) as typeof fetch;
    let cache: RatingsCache = {};
    const ratingsStore = { load: async () => structuredClone(cache), save: async (c: RatingsCache) => void (cache = c) };
    return { urls, fetcher, ratingsStore, cache: () => cache };
  }

  async function connectWith(services: Services, memory = inMemoryStore()) {
    const client = await connect(fixture(), memory, services);
    return (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  }

  it("find_film gives the best guess its IMDb id, rating and vote count, and namesakes without ids", async () => {
    const fake = fakeServices();
    const call = await connectWith({ tmdbToken: "tok", omdbKey: "k", fetcher: fake.fetcher, ratingsStore: fake.ratingsStore });

    const got = JSON.parse(text(await call("find_film", { films: [{ title: "The Revenant", year: 2015 }, { title: "Nope" }] })));
    expect(got[0]).toMatchObject({
      title: "The Revenant",
      year: 2015,
      match: { title: "The Revenant", year: 2015, type: "film", imdbId: "tt1663202", imdbRating: 8, imdbVotes: 923415, tmdbVotes: 18000 },
      otherMatches: [{ title: "The Revenant", year: 2009, tmdbVotes: 40 }],
    });
    expect(got[1]).toEqual({ title: "Nope", match: null, otherMatches: [] });
    // 2 TMDB requests for the found title, 1 for the other, 1 OMDb for the best guess.
    expect(fake.urls.map((u) => u.host)).toEqual(["api.themoviedb.org", "api.themoviedb.org", "api.themoviedb.org", "www.omdbapi.com"]);
    // Released over a year ago, so it's cached and the next lookup skips OMDb.
    expect(fake.cache().tt1663202).toMatchObject({ imdb: "8.0", votes: 923415 });
    fake.urls.length = 0;
    const again = JSON.parse(text(await call("find_film", { films: [{ title: "The Revenant", year: 2015 }] })));
    expect(again[0].match.imdbRating).toBe(8);
    expect(fake.urls.map((u) => u.host)).not.toContain("www.omdbapi.com");
  });

  it("find_film still finds ids without an OMDb key, with null ratings", async () => {
    const fake = fakeServices();
    const call = await connectWith({ tmdbToken: "tok", fetcher: fake.fetcher });
    const got = JSON.parse(text(await call("find_film", { films: [{ title: "The Revenant" }] })));
    expect(got[0].match).toMatchObject({ imdbId: "tt1663202", imdbRating: null, imdbVotes: null });
    expect((await call("find_film", { films: Array.from({ length: 11 }, () => ({ title: "x" })) })).isError).toBe(true);
  });

  it("add_to_watch_next requires an IMDb id, checks it, reports what it matched, and caches the scores", async () => {
    const memory = inMemoryStore();
    const fake = fakeServices();
    const call = await connectWith({ tmdbToken: "tok", omdbKey: "k", fetcher: fake.fetcher, ratingsStore: fake.ratingsStore }, memory);

    expect((await call("add_to_watch_next", { films: [{ title: "The Revenant", reason: "x" }] })).isError).toBe(true); // no id
    const wrong = await call("add_to_watch_next", { films: [{ title: "The Revenant", imdbId: "tt9999999", reason: "x" }] });
    expect(wrong.isError).toBe(true);
    expect(text(wrong)).toContain("tt9999999 (The Revenant)");
    expect(memory.current.picks).toBeNull(); // nothing saved

    const ok = JSON.parse(text(await call("add_to_watch_next", { films: [{ title: "The Revenant", year: 2015, imdbId: "tt1663202", reason: "x" }] })));
    expect(ok.films).toEqual([{ imdbId: "tt1663202", youSaid: "The Revenant (2015)", onImdb: "The Revenant (2015)" }]);
    expect(memory.current.picks?.items[0].imdbId).toBe("tt1663202");
    // The scores it fetched to check the id are kept for the page.
    expect(fake.cache()).toEqual({
      tt1663202: { imdbId: "tt1663202", imdb: "8.0", votes: 923415, released: "2016-01-08", checked: expect.any(String) },
    });
  });

  it("find_film says so when there's no TMDB token", async () => {
    const client = await connect(fixture());
    const res = await client.callTool({ name: "find_film", arguments: { films: [{ title: "Heat" }] } });
    expect(res.isError).toBe(true);
  });

  it("memory tools work before any Letterboxd data is uploaded", async () => {
    const client = await connect(null);
    const res = await client.callTool({ name: "add_taste_note", arguments: { note: "Loves Godzilla" } });
    expect(res.isError).toBeFalsy();
  });

  it("check_films takes a list and answers each film in order", async () => {
    const client = await connect(fixture());
    const res = await client.callTool({
      name: "check_films",
      arguments: { films: [{ title: "suspiria", year: 1977 }, { title: "Mulholland Drive" }] },
    });
    const body = JSON.parse(text(res));
    expect(body).toHaveLength(2);
    expect(body[0].matches).toHaveLength(1);
    expect(body[0].matches[0]).toMatchObject({ name: "Suspiria", year: 1977, rating: 4, watched: true });
    expect(body[1]).toMatchObject({ query: "Mulholland Drive", exactMatch: false, matches: [] });
    // List only: the old single-title form is rejected.
    expect((await client.callTool({ name: "check_films", arguments: { title: "Heat" } })).isError).toBe(true);
    const tooMany = Array.from({ length: 26 }, () => ({ title: "Heat" }));
    expect((await client.callTool({ name: "check_films", arguments: { films: tooMany } })).isError).toBe(true);
  });

  it("get_watched passes filters and sorting through, and has a brief form for whole histories", async () => {
    const call = caller(await connect(fixture()));
    expect((await call("get_watched", { minRating: 4.5, sort: "rating_desc" })).body.items.map((f: { name: string }) => f.name)).toEqual(["Paddington 2", "Amélie"]);
    expect((await call("get_watched", { rated: false })).body.items.map((f: { name: string }) => f.name)).toEqual(["Heat"]);

    const brief = (await call("get_watched", { rated: true, brief: true, limit: 1000, sort: "rating_desc" })).body;
    expect(brief.total).toBe(6);
    expect(brief.items[0]).toEqual({ name: "Paddington 2", year: 2017, rating: 5, liked: false, reviewed: true });
    expect((await call("get_watched", { limit: 1000 })).body).toMatch(/at most 200 without brief/);
  });

  it("tools report missing dataset", async () => {
    const client = await connect(null);
    const res = await client.callTool({ name: "get_watched", arguments: {} });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe(NO_DATA_MESSAGE);
    expect(NO_DATA_MESSAGE).toMatch(/personal page/);
  });

  it("rejects invalid input", async () => {
    const client = await connect(fixture());
    const res = await client.callTool({ name: "get_watched", arguments: { minRating: 9 } });
    expect(res.isError).toBe(true);
    const bad = await client.callTool({ name: "get_watched", arguments: { watchedFrom: "last week" } });
    expect(bad.isError).toBe(true);
  });
});
