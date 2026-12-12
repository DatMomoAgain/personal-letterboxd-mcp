import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  BRIEF_MAX_LIMIT,
  getReviews,
  getTasteSummary,
  getWatched,
  getWatchlist,
  hasSeenAll,
  loggedFilmFinder,
  MAX_LIMIT,
  SUMMARY_REVIEWS,
  WATCHED_REVIEW_CHARS,
  watchedSinceAdded,
} from "./queries.ts";
import {
  addNote,
  addPicks,
  archiveWatched,
  editExamples,
  linkTitles,
  MAX_EXAMPLES,
  setDontRecommend,
  setStanding,
  setTitleNote,
  STANDING_LIMITS,
  titleFinder,
  type Example,
  type TitleRef,
  type Memory,
  type MemoryStore,
  type NoteFields,
  type Pick,
  pickReasonFinder,
  removeNote,
  removePicks,
  type StandingInstruction,
  TOPICS,
  type Topic,
  updateNote,
  updatePick,
} from "./memory.ts";
import { fetchOmdb, findFilm, IMDB_ID, type Ratings, type RatingsCache, recordLookup, resolveRatings } from "./ratings.ts";
import { GUIDE_NAMES, guideBody, skillCatalog } from "./skills.ts";
import type { Dataset } from "./types.ts";

export const NO_DATA_MESSAGE =
  "No Letterboxd data has been uploaded yet. The user can upload their export ZIP on their personal page.";

/** Lets check_films answer from title records before any Letterboxd data is uploaded. */
const EMPTY_DATASET: Dataset = { username: "", uploadedAt: "", ratings: [], watched: [], watchlist: [], diary: [], reviews: [], likedFilms: [] };

/** The tools that change what's saved: each needs the user's yes first. */
export const WRITING_TOOLS = [
  "add_taste_note",
  "update_taste_note",
  "delete_taste_note",
  "save_taste_overview",
  "add_to_watch_next",
  "update_watch_next",
  "remove_from_watch_next",
  "set_dont_recommend",
  "save_title_note",
  "set_standing_instruction",
] as const;

/**
 * Claude's clients cut server instructions off at about 4,000 characters, and anything after the cut never
 * reaches Claude. The fixed text plus the largest allowed standing instructions must stay under this.
 */
export const MAX_INSTRUCTIONS = 3800;

const INTRO =
  "This server holds the user's Letterboxd history (read-only, from a data export; uploadedAt says how recent) " +
  "and a memory you keep for them about their taste in films. Everything in the memory is shown on their personal page.";

const TERMS = [
  "TERMS this server uses:",
  "- Taste notes: themes of their film taste (ids n1, n2…), each with example films. Preferences, not rules.",
  "- Taste overview: a few paragraphs you wrote to them about their taste as a whole.",
  "- Watch next: their own watch-later list (it replaced their Letterboxd watchlist), not a feed of your " +
    "recommendations. Each film keeps the reason you gave when it was added, as watchNextReason.",
  "- Title note: one note per film or series about what the user told you about it in chats, beyond their rating and review.",
  "- dontRecommend: a title they don't want suggested, with their reason.",
  "- Standing instructions: the user's rules for every chat (shown above when there are any).",
  "get_memory returns standing instructions, taste notes, the overview and watch next. Title notes, dontRecommend " +
    "and watchNextReason come per title from check_films; list_title_notes lists every title note.",
].join("\n");

const RULES = [
  "RULES:",
  "- Call get_memory first in any chat about films.",
  "- Never recommend a title with dontRecommend. Check every candidate with one check_films call before suggesting it.",
  `- Never call ${WRITING_TOOLS.slice(0, -1).join(", ")} or ${WRITING_TOOLS.at(-1)} without the user's yes in this ` +
    "conversation. Show the exact text first.",
  "- IMDb ids and IMDb ratings come from find_film, never from your own memory.",
  "- Keep what you learn about their taste here, not in your own built-in memory.",
].join("\n");

const GUIDES_TEXT = [
  "GUIDES: this server has three skills on doing the main jobs well. Load the one that fits before you start; " +
    "if you can't load skills, call get_guide with its name.",
  "- judging-taste: before saying what they like or dislike, and before proposing or changing a taste note or the overview.",
  "- recommending: before suggesting films or series, and for anything on watch next.",
  "- keeping-memory: before saving anything to their memory.",
].join("\n");

/** The server instructions, with the user's standing instructions near the top so they are never cut off. */
export function serverInstructions(standing: StandingInstruction[] = []): string {
  const rules = standing.length
    ? "STANDING INSTRUCTIONS from the user. Follow them in every chat, whether or not you call a tool:\n" +
      standing.map((s) => `- ${s.text}`).join("\n")
    : "";
  return [INTRO, rules, TERMS, RULES, GUIDES_TEXT].filter(Boolean).join("\n\n");
}

const rating = z.number().min(0.5).max(5);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const year = z.number().int().min(1870).max(2100);
const paging = {
  limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe(`Max items (default 50, max ${MAX_LIMIT})`),
  offset: z.number().int().min(0).optional().describe("Items to skip, for paging"),
};
const imdbId = z.string().regex(IMDB_ID, 'An IMDb id like "tt1663202"');

const noteText = z.string().trim().min(1).max(2000).describe("The detail, close to the user's own words");
const example = z.object({
  title: z.string().trim().min(1).max(300).describe("Film or series title"),
  year: year.optional().describe("Release year"),
  imdbId: imdbId.optional().describe("IMDb id from find_film, so the page shows the right poster. Always include it for series."),
  verdict: z.enum(["liked", "disliked", "mixed"]).optional().describe("How it landed with the user"),
  why: z.string().trim().min(1).max(120).optional().describe('A few words, e.g. "beautiful, weak characters"'),
});
const examples = z.array(example).max(MAX_EXAMPLES);
const noteTitle = z.string().trim().min(1).max(80).describe('Short headline for the theme, e.g. "The lead has to click"');
const topic = z
  .enum(Object.keys(TOPICS) as [Topic, ...Topic[]])
  .describe(`Section on the user's page: ${Object.entries(TOPICS).map(([k, v]) => `${k} (${v})`).join(", ")}`);

type ExampleInput = z.infer<typeof example>;
const toExample = (e: ExampleInput): Example => ({ ...e, year: e.year ?? null });
/** Tool input → NoteFields (undefined stays "unchanged", null clears). */
const fields = (f: { title?: string | null; topic?: Topic | null; examples?: Example[] | null }): NoteFields => f;

const readOnly = { readOnlyHint: true, openWorldHint: false } as const;
const writes = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });

/** The first sentence of a watch-next reason (or its first 160 characters), for get_memory's short list. */
function shortReason(text: string): string {
  const m = /^(.{20,200}?[.!?])(\s|$)/.exec(text.trim());
  const first = m ? m[1] : text.trim();
  return first.length > 200 ? first.slice(0, 160) + "…" : first;
}

/** Where OMDb scores are cached (KV in production), shared with the page. */
export interface RatingsStore {
  load(): Promise<RatingsCache>;
  save(cache: RatingsCache): Promise<void>;
}

/** Outside services the tools may call. All optional: without them find_film fails, and ids and ratings go unchecked. */
export interface Services {
  /** TMDB "API Read Access Token", for find_film. */
  tmdbToken?: string;
  /** OMDb API key, for IMDb ratings in find_film and to check the ids passed to add_to_watch_next. */
  omdbKey?: string;
  /** Without one, nothing is cached between calls. */
  ratingsStore?: RatingsStore;
  fetcher?: typeof fetch;
}

/** find_film takes at most this many titles: 3 outside requests each (TMDB search, TMDB id, OMDb), well under Workers Free's 50 per call. */
const MAX_FIND_TITLES = 10;
/** check_films makes no outside requests; this only keeps the reply a sensible size. */
const MAX_SEEN_TITLES = 25;

/** One server per request (or stdio connection): its instructions carry the user's current standing instructions. */
export async function buildServer(data: Dataset | null, memory: MemoryStore, services: Services = {}): Promise<McpServer> {
  const [initial, skills] = await Promise.all([memory.load(), skillCatalog()]);
  const server = new McpServer({ name: "letterboxd", version: "2.0.0" }, { instructions: serverInstructions(initial.standing) });
  skills.attach(server);

  const now = () => new Date().toISOString();
  const { tmdbToken, omdbKey, fetcher = fetch } = services;
  const ratingsStore: RatingsStore = services.ratingsStore ?? { load: async () => ({}), save: async () => {} };

  const watched = (p: Pick) => watchedSinceAdded(data, p);
  /** Saves memory with watched picks moved to pastPicks (the page hides them anyway), so the list is what the page shows. */
  const savePicks = async (m: Memory): Promise<Memory> => {
    const { memory: next } = archiveWatched(m, watched, now());
    await memory.save(next);
    return next;
  };
  const logged = loggedFilmFinder(data);
  /** Records the Letterboxd link of each title's logged film, so later joins are exact (housekeeping, not a user change). */
  const link = (m: Memory) => linkTitles(m, (r) => logged(r)?.uri);
  const reason = z.string().trim().min(1).max(1000).describe("Why it suits them, in terms of their own taste; shown on their page");
  const noteId = z.string().min(1).describe("The taste note's id (n1, n2…), from get_memory");

  // ---------- guides ----------

  server.registerTool(
    "get_guide",
    {
      title: "Read a guide",
      description:
        "Returns one of this server's guides, the same text as its skill: judging-taste (working out what the user " +
        "likes, with counter-examples), recommending (suggesting films; watch next), keeping-memory (saving to their memory). " +
        "Use it when you can't load the skill itself.",
      inputSchema: z.object({ name: z.enum(GUIDE_NAMES).describe("Which guide") }),
      annotations: readOnly,
    },
    async ({ name }) => ({ content: [{ type: "text" as const, text: guideBody(name) }] }),
  );

  // ---------- taste memory ----------

  server.registerTool(
    "get_memory",
    {
      title: "Taste memory",
      description:
        "Call this first in any chat about films. Returns the user's standing instructions, taste notes (with ids), " +
        "the taste overview you wrote, and their watch next list with a short reason per film (fullReasons: true for " +
        "the whole text). Title notes and dontRecommend reasons aren't here: see check_films and list_title_notes.",
      inputSchema: z.object({
        fullReasons: z.boolean().optional().describe("true: each watch next film's whole reason, not just its first sentence"),
      }),
      annotations: readOnly,
    },
    async ({ fullReasons }) => {
      // Housekeeping, not a change the user makes: picks they've since watched move to pastPicks with their reasons,
      // and title records pick up the Letterboxd link of films logged since (e.g. after an upload).
      const loaded = await memory.load();
      const { memory: archived, moved } = archiveWatched(loaded, watched, now());
      const { memory: m, changed } = link(archived);
      if (moved.length || changed) await memory.save(m);
      return json({
        standingInstructions: (m.standing ?? []).map(({ id, text }) => ({ id, text })),
        tasteNotes: m.notes,
        tasteOverview: m.overview,
        watchNext: m.picks && {
          updatedAt: m.picks.updatedAt,
          films: m.picks.items.map((p) => ({
            title: p.title,
            year: p.year,
            ...(p.imdbId && { imdbId: p.imdbId }),
            reason: fullReasons ? p.why : shortReason(p.why),
            ...(p.addedAt && { addedOn: p.addedAt.slice(0, 10) }),
            ...(p.rewatch && { rewatch: true }),
          })),
        },
      });
    },
  );

  server.registerTool(
    "add_taste_note",
    {
      title: "Add a taste note",
      description:
        "Save a new taste note: one theme of the user's film taste. Only after the user agrees to the text you showed " +
        "them. If it fits an existing note's theme, extend that note with update_taste_note instead. Returns the note with its id.",
      inputSchema: z.object({
        note: noteText,
        title: noteTitle.optional(),
        topic: topic.optional(),
        examples: examples.optional().describe(`Up to ${MAX_EXAMPLES} films that show this theme, from their history or what they told you`),
      }),
      annotations: writes,
    },
    async ({ note, title, topic, examples }) => {
      const result = addNote(await memory.load(), note, now(), fields({ title, topic, examples: examples?.map(toExample) }));
      await memory.save(result.memory);
      return json(result.note);
    },
  );

  server.registerTool(
    "update_taste_note",
    {
      title: "Update a taste note",
      description:
        "Change a taste note by id. Only the fields you pass change; null clears title or topic. For example films, " +
        "either pass examples (the whole new list) or addExamples/removeExamples to change single films. " +
        "Only after the user confirms the change.",
      inputSchema: z.object({
        id: noteId,
        note: noteText.optional(),
        title: noteTitle.nullable().optional().describe("New headline for the theme; null to clear it"),
        topic: topic.nullable().optional().describe(`New section on their page (${Object.keys(TOPICS).join(", ")}); null to clear it`),
        examples: examples.nullable().optional().describe("The whole new list of example films; null to clear it"),
        addExamples: z.array(example).min(1).max(MAX_EXAMPLES).optional().describe("Films to add (a film already there is replaced)"),
        removeExamples: z.array(z.string().trim().min(1)).min(1).max(MAX_EXAMPLES).optional().describe("Titles of example films to remove"),
      }),
      annotations: { ...writes, idempotentHint: true },
    },
    async ({ id, note, title, topic, examples, addExamples, removeExamples }) => {
      if (examples !== undefined && (addExamples || removeExamples)) return fail("Pass either examples or addExamples/removeExamples, not both.");
      const m = await memory.load();
      const current = m.notes.find((n) => n.id === id);
      if (!current) return fail(`No taste note with id ${id}. Call get_memory to see the ids.`);
      let list = examples === null ? null : examples?.map(toExample);
      if (addExamples || removeExamples) {
        list = editExamples(current.examples ?? [], (addExamples ?? []).map(toExample), removeExamples ?? []);
        if (list.length > MAX_EXAMPLES) return fail(`A note can have at most ${MAX_EXAMPLES} examples (this would be ${list.length}). Remove some first.`);
      }
      const next = updateNote(m, id, note, now(), fields({ title, topic, examples: list }));
      await memory.save(next!);
      return json({ updated: id, examples: next!.notes.find((n) => n.id === id)?.examples?.map((e) => e.title) ?? [] });
    },
  );

  server.registerTool(
    "delete_taste_note",
    {
      title: "Delete a taste note",
      description: "Delete a taste note by id, when it's wrong or no longer true. Only after the user confirms. To correct it instead, use update_taste_note.",
      inputSchema: z.object({ id: noteId }),
      annotations: { ...writes, destructiveHint: true, idempotentHint: true },
    },
    async ({ id }) => {
      const next = removeNote(await memory.load(), id);
      if (!next) return fail(`No taste note with id ${id}. Call get_memory to see the ids.`);
      await memory.save(next);
      return json({ deleted: id });
    },
  );

  server.registerTool(
    "save_taste_overview",
    {
      title: "Save the taste overview",
      description:
        "Replace the taste overview shown on the user's page: a few short paragraphs to them, in second person, " +
        "grounded in their ratings, reviews and notes. Only after the user agrees to the rewrite.",
      inputSchema: z.object({ text: z.string().trim().min(1).max(6000).describe("The whole new overview; it replaces the old one") }),
      annotations: { ...writes, idempotentHint: true },
    },
    async ({ text }) => {
      await memory.save({ ...(await memory.load()), overview: { text, updatedAt: now() } });
      return json({ saved: true });
    },
  );

  server.registerTool(
    "set_standing_instruction",
    {
      title: "Set a standing instruction",
      description:
        "Add, change or delete one of the user's standing instructions: short rules for every chat, sent with this " +
        "server's instructions. No id: add one. id and text: replace it. id and text null: delete it. " +
        `At most ${STANDING_LIMITS.count}, ${STANDING_LIMITS.total} characters in all. Takes effect from the next chat. ` +
        "Only after the user confirms the exact text.",
      inputSchema: z.object({
        id: z.string().min(1).optional().describe("The instruction's id (s1, s2…), from get_memory; leave out to add a new one"),
        text: z.string().trim().min(1).max(STANDING_LIMITS.chars).nullable().describe("The rule, a sentence or two; null with an id to delete it"),
      }),
      annotations: { ...writes, destructiveHint: true },
    },
    async ({ id, text }) => {
      const next = setStanding(await memory.load(), id, text, now());
      if (typeof next === "string") return fail(next);
      await memory.save(next);
      return json({ standingInstructions: (next.standing ?? []).map(({ id, text }) => ({ id, text })) });
    },
  );

  // ---------- watch next ----------

  server.registerTool(
    "find_film",
    {
      title: "Find a film's IMDb id and rating",
      description:
        `Look up films or series by title (up to ${MAX_FIND_TITLES} per call). The best guess comes with its IMDb id, ` +
        "IMDb rating and vote count, year, type and the start of the plot. otherMatches lists namesakes without ids: if " +
        "the best guess isn't the one you mean, call again with the year, and type if a film and a series share a name.",
      inputSchema: z.object({
        films: z
          .array(
            z.object({
              title: z.string().trim().min(1).max(300).describe("Film or series title"),
              year: year.optional().describe("Release year"),
              type: z.enum(["film", "series"]).optional().describe("Only match this kind, e.g. the film, not the same-named series"),
            }),
          )
          .min(1)
          .max(MAX_FIND_TITLES)
          .describe("Every title to look up, in one call"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ films }) => {
      if (!tmdbToken) return fail("Film lookup isn't set up on this server (no TMDB token), so IMDb ids can't be looked up here.");
      const found = await Promise.allSettled(films.map((f) => findFilm(f, tmdbToken, fetcher)));
      const searches = found.map((r) => (r.status === "fulfilled" ? r.value : null));

      // IMDb ratings for the best guesses: cached ones free, the rest one OMDb request each.
      const ids = searches.flatMap((s) => (s?.best?.imdbId ? [s.best.imdbId] : []));
      let ratings: Ratings = new Map();
      if (omdbKey && ids.length) {
        const r = await resolveRatings(ids, await ratingsStore.load(), omdbKey, new Date(), fetcher, ids.length);
        if (r.changed) await ratingsStore.save(r.cache);
        ratings = r.ratings;
      }

      return json(
        films.map((f, i) => {
          const s = searches[i];
          if (!s) return { ...f, match: null, error: "Lookup failed; try again." };
          if (!s.best) return { ...f, match: null, otherMatches: [] };
          const scores = s.best.imdbId ? ratings.get(s.best.imdbId) : undefined;
          return {
            ...f,
            match: { ...s.best, imdbRating: scores?.imdb ? Number(scores.imdb) : null, imdbVotes: scores?.votes ?? null },
            otherMatches: s.others,
          };
        }),
      );
    },
  );

  server.registerTool(
    "add_to_watch_next",
    {
      title: "Add to watch next",
      description:
        "Add films the user has said they're going to watch to the top of their watch next list, in the order given. " +
        "Only after they confirm saving them; never just because you recommended them. Pass only the new films (a film " +
        "already on the list moves to the top with its new reason). Each needs its IMDb id from find_film; the reply " +
        "says what each id is on IMDb, so check it. Films they've seen are left out unless you pass rewatch: true.",
      inputSchema: z.object({
        films: z
          .array(
            z.object({
              title: z.string().trim().min(1).max(300).describe("Title as on Letterboxd"),
              year: year.optional().describe("Release year"),
              imdbId: imdbId.describe("From find_film"),
              reason,
              rewatch: z.boolean().optional().describe("true: they've seen it and want to watch it again"),
            }),
          )
          .min(1)
          .max(20)
          .describe("Only the new films, in the order they should appear"),
      }),
      annotations: { ...writes, idempotentHint: true },
    },
    async ({ films }) => {
      // Check every id against IMDb (via OMDb) before saving, so a wrong id never reaches the page.
      const checked = omdbKey ? await Promise.allSettled(films.map((p) => fetchOmdb(p.imdbId, omdbKey, fetcher))) : null;
      const unknown = films.filter((_, i) => checked?.[i].status === "fulfilled" && checked[i].value === null);
      if (unknown.length) {
        return fail(
          `Nothing was saved. IMDb has no title with these ids: ${unknown.map((p) => `${p.imdbId} (${p.title})`).join(", ")}. ` +
            "Look them up with find_film and save again.",
        );
      }
      const at = now();
      const items: Pick[] = films.map((p) => ({
        title: p.title,
        year: p.year ?? null,
        imdbId: p.imdbId,
        why: p.reason,
        addedAt: at,
        ...(p.rewatch && { rewatch: true as const }),
      }));
      // Films they've already watched never go on the list (so they don't land in pastPicks either), unless it's a rewatch.
      const leftOut = items.filter((p) => !p.rewatch && watchedSinceAdded(data, { ...p, addedAt: undefined }));
      const saved = await savePicks(addPicks(await memory.load(), items.filter((p) => !leftOut.includes(p)), at));

      // Keep the scores just fetched, so the page doesn't look the same films up again.
      if (checked?.some((r) => r.status === "fulfilled")) {
        const cache = await ratingsStore.load();
        const when = new Date();
        let changed = false;
        checked.forEach((r, i) => {
          if (r.status === "fulfilled" && recordLookup(cache, films[i].imdbId, r.value, when)) changed = true;
        });
        if (changed) await ratingsStore.save(cache);
      }
      return json({
        saved: items.length - leftOut.length,
        onList: saved.picks?.items.length ?? 0,
        ...(leftOut.length > 0 && {
          leftOutAlreadySeen: leftOut.map((p) => `${p.title}${p.year ? ` (${p.year})` : ""}`),
          ifTheyWantToRewatch: "add it again with rewatch: true",
        }),
        check: "Make sure each id is the film you meant; if not, remove it with remove_from_watch_next and add the right id.",
        films: films.map((p, i) => {
          const r = checked?.[i];
          const onImdb = r?.status === "fulfilled" && r.value ? `${r.value.title} (${r.value.year})` : "could not be checked";
          return { imdbId: p.imdbId, youSaid: `${p.title}${p.year ? ` (${p.year})` : ""}`, onImdb };
        }),
      });
    },
  );

  server.registerTool(
    "update_watch_next",
    {
      title: "Edit a watch next film",
      description:
        "Change a film on the watch next list, found by its IMDb id (from get_memory), e.g. to rewrite its reason. Only " +
        "the fields you pass change, and it keeps its place. To swap in a different film, remove this one and add the " +
        "other. Only after the user confirms.",
      inputSchema: z.object({
        imdbId: imdbId.describe("The film's IMDb id, from get_memory"),
        reason: reason.optional(),
        title: z.string().trim().min(1).max(300).optional().describe("Title as on Letterboxd"),
        year: year.optional().describe("Release year"),
      }),
      annotations: { ...writes, idempotentHint: true },
    },
    async ({ imdbId, reason, title, year }) => {
      if (reason === undefined && title === undefined && year === undefined) return fail("Nothing to change: pass reason, title or year.");
      const next = updatePick(await memory.load(), imdbId, { why: reason, title, year }, now());
      if (!next) return fail(`No film with IMDb id ${imdbId} on watch next. Call get_memory to see the list.`);
      await savePicks(next);
      return json({ updated: imdbId });
    },
  );

  server.registerTool(
    "remove_from_watch_next",
    {
      title: "Remove from watch next",
      description:
        "Take films off the watch next list by IMDb id (from get_memory): ones the user isn't interested in any more, " +
        "or that were added under the wrong id. Only after the user confirms.",
      inputSchema: z.object({ imdbIds: z.array(imdbId).min(1).max(20).describe("IMDb ids of the films to remove, from get_memory") }),
      annotations: { ...writes, destructiveHint: true, idempotentHint: true },
    },
    async ({ imdbIds }) => {
      const current = await memory.load();
      const onList = new Set((current.picks?.items ?? []).flatMap((p) => (p.imdbId ? [p.imdbId] : [])));
      const notOnList = imdbIds.filter((id) => !onList.has(id));
      if (notOnList.length === imdbIds.length) return fail(`None of these are on watch next: ${notOnList.join(", ")}. Call get_memory to see the list.`);
      const saved = await savePicks(removePicks(current, imdbIds, now()));
      return json({
        removed: imdbIds.filter((id) => onList.has(id)),
        ...(notOnList.length > 0 && { notOnList }),
        onList: saved.picks?.items.length ?? 0,
      });
    },
  );

  // ---------- per-title records ----------

  const titleRef = {
    title: z.string().trim().min(1).max(300).describe("Title as on Letterboxd, if they've logged it"),
    year: year.optional().describe("Release year (first year, for a series)"),
    imdbId: imdbId.describe("From find_film"),
  };
  /** What a write reports about each title: whether it matched a film logged on Letterboxd. */
  const loggedAs = (t: TitleRef, m: Memory) => {
    const f = logged({ title: t.title, year: t.year, letterboxdUri: m.titles?.[t.imdbId]?.letterboxdUri });
    return f ? `logged: ${f.name}${f.year ? ` (${f.year})` : ""}` : "not logged on Letterboxd";
  };
  const label = (t: TitleRef) => `${t.title}${t.year ? ` (${t.year})` : ""}`;

  server.registerTool(
    "set_dont_recommend",
    {
      title: "Set don't-recommend reasons",
      description:
        "Mark films or series the user doesn't want suggested, each with their reason (seen elsewhere, disliked, not " +
        "now, …); reason null takes a title off again. Only after they confirm. Each needs its IMDb id from find_film. " +
        "The reply says whether each title matched a film logged on Letterboxd.",
      inputSchema: z.object({
        entries: z
          .array(
            z.object({
              ...titleRef,
              reason: z
                .string()
                .trim()
                .min(1)
                .max(300)
                .nullable()
                .describe('Why, in their words, e.g. "seen it, series" or "not now"; null to take it off'),
            }),
          )
          .min(1)
          .max(20)
          .describe("One entry per title"),
      }),
      annotations: { ...writes, idempotentHint: true },
    },
    async ({ entries }) => {
      const at = now();
      let m = await memory.load();
      const before = m;
      for (const e of entries) m = setDontRecommend(m, { imdbId: e.imdbId, title: e.title, year: e.year ?? null }, e.reason, at);
      m = link(m).memory;
      await memory.save(m);
      return json(
        entries.map((e) => {
          const t = { imdbId: e.imdbId, title: e.title, year: e.year ?? null };
          const was = before.titles?.[e.imdbId]?.dontRecommend;
          const status = e.reason === null ? (was ? "taken off" : "wasn't on it") : was ? "reason changed" : "added";
          return { imdbId: e.imdbId, title: label(t), dontRecommend: status, letterboxd: loggedAs(t, m) };
        }),
      );
    },
  );

  server.registerTool(
    "save_title_note",
    {
      title: "Save a title note",
      description:
        "Set the title note for one film or series: what the user told you about it in chats that their rating and " +
        "review don't show. It replaces the whole text (the old text is kept as the previous version), so read the " +
        "current note with check_films first and show them the full new text. Note null deletes it. Needs the IMDb id " +
        "from find_film. Only after they confirm. The reply says whether the title matched a film logged on Letterboxd.",
      inputSchema: z.object({
        ...titleRef,
        note: z.string().trim().min(1).max(2000).nullable().describe("The whole note, close to their words; null to delete it"),
      }),
      annotations: { ...writes, idempotentHint: true },
    },
    async ({ imdbId, title, year, note }) => {
      const t = { imdbId, title, year: year ?? null };
      const before = (await memory.load()).titles?.[imdbId]?.note;
      if (note === null && !before) return fail(`${label(t)} has no title note to delete.`);
      const m = link(setTitleNote(await memory.load(), t, note, now())).memory;
      await memory.save(m);
      return json({
        imdbId,
        title: label(t),
        titleNote: note === null ? "deleted" : before ? "replaced (the old text is kept as the previous version)" : "saved",
        letterboxd: loggedAs(t, m),
      });
    },
  );

  server.registerTool(
    "list_title_notes",
    {
      title: "List title notes",
      description:
        "Every title note, most recently changed first, with the user's Letterboxd rating where they've logged the " +
        "title. Use it to look for patterns across what they've told you about single films.",
      inputSchema: z.object({ ...paging }),
      annotations: readOnly,
    },
    async ({ limit, offset }) => {
      const notes = Object.entries((await memory.load()).titles ?? {})
        .flatMap(([id, r]) => (r.note ? [{ id, r, note: r.note }] : []))
        .sort((a, b) => b.note.updatedAt.localeCompare(a.note.updatedAt));
      const start = offset ?? 0;
      const items = notes.slice(start, start + (limit ?? 50)).map(({ id, r, note }) => {
        const f = logged(r);
        return {
          title: r.title,
          year: r.year,
          imdbId: id,
          titleNote: note.text,
          updatedOn: note.updatedAt.slice(0, 10),
          letterboxd: f ? { rating: f.rating, liked: f.liked } : "not logged",
          ...(r.dontRecommend && { dontRecommend: r.dontRecommend.reason }),
        };
      });
      return json({ total: notes.length, offset: start, items });
    },
  );

  // ---------- Letterboxd data (read-only) ----------

  /** Wraps a query: JSON text result, or the no-data error when nothing is uploaded. check_films works without data. */
  const answer =
    <A>(fn: (d: Dataset, args: A) => unknown) =>
    async (args: A) => {
      if (!data) return fail(NO_DATA_MESSAGE);
      return json(fn(data, args));
    };

  /** Adds watchNextReason (and addedToWatchNextOn, when known) to a film that was on watch next. */
  const withReasonsFrom = (m: Memory) => {
    const find = pickReasonFinder(m);
    return <F extends { name: string; year: number | null }>(f: F) => {
      const r = find(f);
      return r ? { ...f, watchNextReason: r.why, ...(r.addedAt && { addedToWatchNextOn: r.addedAt.slice(0, 10) }) } : f;
    };
  };

  server.registerTool(
    "get_taste_summary",
    {
      title: "Taste summary",
      description:
        `Overview of the user's ratings: counts, average, rating distribution, top and lowest rated films, decades, and their most recent written reviews (up to ${SUMMARY_REVIEWS}; get_reviews has the rest).`,
      annotations: readOnly,
    },
    async () => answer((d) => getTasteSummary(d))({}),
  );

  server.registerTool(
    "check_films",
    {
      title: "Look up titles",
      description:
        "Everything known about a list of films or series, in one call: use it before recommending, and before asking " +
        "the user about a film. Titles match forgivingly (case, accents, punctuation, a leading 'The'); pass the IMDb " +
        "id too when you have it. One result per title, in order: matches (their Letterboxd records: watched, star " +
        "rating, diary dates, watchlist and liked flags, reviews; empty means no record), dontRecommend (never suggest " +
        "it), titleNote, and watchNextReason (onWatchNext: still on the list). exactMatch false means the matches are " +
        "other films with similar titles, not proof they've seen this one.",
      inputSchema: z.object({
        films: z
          .array(
            z.object({
              title: z.string().min(1).describe("Film or series title"),
              year: year.optional().describe("Release year, to pick between remakes"),
              imdbId: imdbId.optional().describe("IMDb id, when known, for an exact match on title notes and dontRecommend"),
            }),
          )
          .min(1)
          .max(MAX_SEEN_TITLES)
          .describe("Every title to check, in one call"),
      }),
      annotations: readOnly,
    },
    async ({ films }) => {
      const m = await memory.load();
      const withReason = withReasonsFrom(m);
      const reasonFor = pickReasonFinder(m);
      const recordFor = titleFinder(m);
      return json(
        hasSeenAll(data ?? EMPTY_DATASET, films).map((r, i) => {
          const q = films[i];
          const matches = r.matches.map(withReason);
          const loggedMatch = r.exactMatch ? r.matches.find((x) => x.watched) : undefined;
          const rec = recordFor({ name: q.title, year: q.year ?? loggedMatch?.year ?? null, uri: loggedMatch?.uri, imdbId: q.imdbId });
          // A watch next film they haven't logged has no match to carry its reason, so it goes on the result itself.
          const pick = matches.some((x) => "watchNextReason" in x) ? undefined : reasonFor({ name: q.title, year: q.year ?? null });
          return {
            ...r,
            ...(q.imdbId && { imdbId: q.imdbId }),
            ...(rec?.dontRecommend && { dontRecommend: { reason: rec.dontRecommend.reason, addedOn: rec.dontRecommend.addedAt.slice(0, 10) } }),
            ...(rec?.note && { titleNote: { text: rec.note.text, updatedOn: rec.note.updatedAt.slice(0, 10) } }),
            ...(rec && !q.imdbId && { recordImdbId: rec.imdbId }),
            ...(pick && {
              watchNextReason: pick.why,
              ...(pick.addedAt && { addedToWatchNextOn: pick.addedAt.slice(0, 10) }),
              ...(pick.onList && { onWatchNext: true }),
            }),
            matches,
          };
        }),
      );
    },
  );

  server.registerTool(
    "get_watched",
    {
      title: "Watched films",
      description:
        "Every film the user has watched, rated or not, newest watch first by default. brief: true gives only name, " +
        `year, rating, liked and reviewed, up to ${BRIEF_MAX_LIMIT} per call, enough to go through their whole history. ` +
        "Otherwise each film has its rating (null if unrated), liked and watchlist flags, diary dates, lastDate and " +
        `reviews cut to ${WATCHED_REVIEW_CHARS} characters (get_reviews has the full text), plus watchNextReason and ` +
        "hasTitleNote where they apply. A rating filter leaves out unrated films.",
      inputSchema: z.object({
        rated: z.boolean().optional().describe("true: only rated films; false: only unrated ones"),
        minRating: rating.optional().describe("Lowest star rating to include (0.5 to 5)"),
        maxRating: rating.optional().describe("Highest star rating to include (0.5 to 5)"),
        yearFrom: year.optional().describe("Earliest release year"),
        yearTo: year.optional().describe("Latest release year"),
        watchedFrom: day.optional().describe("Only films watched on or after this day"),
        watchedTo: day.optional().describe("Only films watched on or before this day"),
        sort: z
          .enum(["date_desc", "date_asc", "rating_desc", "rating_asc", "year_desc", "year_asc", "title"])
          .optional()
          .describe("By watch date (default date_desc), star rating, release year or title"),
        brief: z.boolean().optional().describe("true: one short row per film (name, year, rating, liked, reviewed)"),
        limit: z.number().int().min(1).max(BRIEF_MAX_LIMIT).optional().describe(`Max films (default 50; max ${MAX_LIMIT}, or ${BRIEF_MAX_LIMIT} with brief)`),
        offset: paging.offset,
      }),
      annotations: readOnly,
    },
    async (a) => {
      if (!a.brief && a.limit !== undefined && a.limit > MAX_LIMIT) return fail(`limit can be at most ${MAX_LIMIT} without brief: true.`);
      const m = await memory.load();
      const withReason = withReasonsFrom(m);
      const recordFor = titleFinder(m);
      return answer((d, b: typeof a) => {
        if (b.brief) return getWatched(d, { ...b, brief: true });
        const page = getWatched(d, { ...b, brief: false });
        return { ...page, items: page.items.map((f) => ({ ...withReason(f), ...(recordFor(f)?.note && { hasTitleNote: true }) })) };
      })(a);
    },
  );

  server.registerTool(
    "get_watchlist",
    {
      title: "Letterboxd watchlist",
      description:
        "Their old Letterboxd watchlist from the export, most recently added first: title, year, date added. The films " +
        "they've chosen to watch next are on watch next (get_memory). To check specific films, use check_films.",
      inputSchema: z.object({ ...paging }),
      annotations: readOnly,
    },
    answer(getWatchlist),
  );

  server.registerTool(
    "get_reviews",
    {
      title: "Reviews",
      description:
        "The user's written reviews, newest first: their own words on what worked and what didn't. Filter by title " +
        "(forgiving, like check_films) or star rating, e.g. maxRating 2.5 to see what they dislike and why.",
      inputSchema: z.object({
        title: z.string().min(1).optional().describe("Film title"),
        minRating: rating.optional().describe("Lowest star rating to include (0.5 to 5)"),
        maxRating: rating.optional().describe("Highest star rating to include (0.5 to 5)"),
        ...paging,
      }),
      annotations: readOnly,
    },
    answer(getReviews),
  );

  return server;
}
