// The guides this server ships as skills (the MCP Skills extension, SEP-2640): how to do the main jobs
// well with its tools. Clients that load skills read them as skill://<name>/SKILL.md; for the others,
// the get_guide tool returns the same text. Workers have no file system, so they live here as strings.
import { SkillsExtension, memorySkillFiles, type SkillCatalog } from "@modelcontextprotocol/server/ext/skills";

const JUDGING_TASTE = `---
name: judging-taste
description: How to work out what the user likes or dislikes in films by counting across all their rated films, counter-examples included, instead of trusting a few films that fit. Use before telling them they like or dislike something (a genre, pace, tone, length, era, director, kind of lead), before proposing or changing a taste note, and before rewriting their taste overview.
---

# Judging the user's taste

A claim about their taste ("you don't like slow films") is only worth making if it holds across their whole history. A few films that fit prove nothing: most traits turn up in films they loved and in films they disliked. Count first, then judge.

## The check

1. Name the trait precisely: "long, quiet stretches with little plot", not "boring".
2. Get every film they've rated in one call: get_watched with rated: true, brief: true, limit: 1000. It returns name, year, rating, liked and whether there's a review.
3. Go through the whole list and mark every film that has the trait, from your own knowledge of the films. Look hardest for the films that would undercut the idea: they matter more than the ones that support it. Leave out films you don't know well enough to judge.
4. Read their own words on the marked films: get_reviews (by title, or a rating range) and list_title_notes. A high rating can come despite the trait rather than because of it, and their words usually say which.
5. Split the marked films by how they rated them. Read the stars the way their taste notes say they rate (for example, what counts as average for them).
6. Give the verdict with the count and some names, for example: "Of the 9 slow films you've rated, 5 are 3.5★ or more (…) and 4 are 2.5★ or less (…), so pace alone doesn't predict your rating. What the low ones share is …". If the split is mixed, say there's no clear pattern, or look for a narrower trait that does separate them.
7. If it's still unclear why one film landed and a similar one didn't, ask the user. They would rather be asked than have you guess.

Show the count in your reply, briefly, so the user can see what the verdict rests on.

## Weighing the evidence

- Their written reviews are the best evidence of why they liked or disliked something. Reason from their words, not from star ratings or genre alone.
- A film without a review is not less important: many were rated before they started writing reviews.
- One review explains one film. Don't turn it into a general rule.
- Recent reviews and recent chats are a few data points among all their ratings. Don't weigh them more than the rest.
- A recommendation that missed is one data point. If it fit their taste and was well regarded, it wasn't a bad pick: don't drop similar films or rewrite their taste because of one miss.
- Films that were on their watch next list carry watchNextReason: the reason you gave when it was added. Compare it with how the film landed to learn what you got right or wrong.

## Taste notes

- Propose a note only when the check supports it, or when the user states the preference in general terms themselves.
- When you propose one, mention the counter-examples you found. If they undercut the idea, don't propose it.
- Notes are preferences, not dealbreakers, unless the user calls something a dealbreaker. Use them to weigh films, never to filter them out.
- Saving a note follows the keeping-memory guide.
`;

const RECOMMENDING = `---
name: recommending
description: How to suggest films or series to the user and keep their watch next list. Use when they ask what to watch or for films like one they liked, and when a film should go on, change on or come off their watch next list.
---

# Recommending

1. If you haven't this chat, call get_memory: standing instructions, taste notes, the taste overview and their watch next list. get_taste_summary adds their rating spread, top films and recent reviews.
2. Shortlist from their taste notes and history. Judge fit by what actually predicts their ratings (the judging-taste guide), not by one surface trait.
3. Check every candidate in one check_films call. For each title it gives: whether they've seen it and their rating; dontRecommend (never suggest those); its titleNote (what they told you about it before, e.g. that they turned it down); and watchNextReason if it was on their list before. Drop what they've seen unless they want rewatches. Don't bring back a title they turned down unless you have a new reason, and say so.
4. Look the shortlist up with one find_film call and quote its IMDb rating and vote count as given. Never estimate a rating.
5. Recommend in the chat, each with a reason in terms of their own taste and any real risk.

# Watch next

- Watch next is the user's own watch-later list, shown on their personal page (it replaced their Letterboxd watchlist). It is not a feed of your recommendations.
- Add a film (add_to_watch_next) only when they say they're going to watch it and agree to saving it. Never add a film just because you recommended it.
- Each film needs its IMDb id from find_film. Pass only the new films; the ones already on the list stay. Read the reply: it says what each id is on IMDb. If one is the wrong film, take it off (remove_from_watch_next) and add the right id.
- The reason you save is shown on their page: write it to them, a sentence or two in terms of their taste.
- For a film they've seen and want to watch again, pass rewatch: true. It leaves the list once they log a new watch.
- Ask before changing a film's reason (update_watch_next) or taking films off (remove_from_watch_next).
- A film leaves the list by itself once they log it on Letterboxd. Its reason stays with it as watchNextReason in check_films and get_watched.
`;

const KEEPING_MEMORY = `---
name: keeping-memory
description: How to save what the user tells you into their memory on this server (taste notes, title notes, don't-recommend, standing instructions, the taste overview) and keep it accurate. Use when they explain a preference, react to a particular film, rule a title out, give you a rule for future chats, correct something you saved, or ask you to update what's there.
---

# Keeping the user's memory

Everything here is shown on the user's personal page, and it is where they want what you learn about their taste kept: not in your own built-in memory.

## Where each thing goes

| What they told you | Where it goes | Tool |
| --- | --- | --- |
| A preference that holds across films ("I need a lead I can connect with") | a taste note | add_taste_note, or update_taste_note to extend a note on the same theme |
| Something about one film or series that their rating and review don't show (why a 3★ was a letdown; that they turned it down as too light) | that title's title note | save_title_note |
| A title they don't want suggested (seen it elsewhere, disliked it, not now, won't watch it) | don't recommend, with their reason | set_dont_recommend |
| A rule for how you should behave in every chat (spoilers, how to talk about films) | a standing instruction | set_standing_instruction |
| How their taste looks as a whole | the taste overview | save_taste_overview |

## Every save

1. Read what's there first: get_memory for taste notes and standing instructions, check_films for a title's note and don't-recommend reason.
2. Show the exact text you'd save and wait for their yes. They often fix the wording; keep their fixes.
3. Write it clearly in your own words, keeping their meaning. Don't just echo what they typed, and don't repeat what their Letterboxd review already says.
4. Read the tool's reply: it says what was saved and whether the title matched a film they logged on Letterboxd.

## Taste notes

- One theme per note: a short title, a topic (the section of their page), the detail close to their words, and up to 12 example films, each with how it landed (liked, disliked or mixed) and a few words on why.
- Before proposing one, run the check in the judging-taste guide.
- If it belongs to an existing note's theme, extend that note instead of adding a near-duplicate: update_taste_note with addExamples, removeExamples or new text.
- Suggest fixing or deleting a note when their newer ratings or words contradict it.
- Give an example its imdbId from find_film; always for a series, or the page may show a same-named film's poster.

## Title notes

- A title note is one text per film or series: what the user told you about it in chats. Any title can have one, logged on Letterboxd or not.
- Saving replaces the whole text (the old text is kept as the previous version). So read the current note with check_films, then show the full new text, keeping what's still true.
- It needs the title's IMDb id from find_film. If the reply says "not logged on Letterboxd" but they have logged it, save again with the title and year as Letterboxd has them.
- Before asking them about a film, check_films: if its title note already answers your question, don't ask again.
- A reason that holds across several films belongs in a taste note.

## Don't recommend

- When they turn down or rule out a single title, offer set_dont_recommend with their reason in their words, rather than a taste note. Reason null takes a title off again.

## Standing instructions

- Short rules the user wants followed in every chat. They are sent with this server's instructions, so they reach you even when no tool is called (during a watch-along, say).
- Keep each to a sentence or two; there can be a few, and their total length is capped. Facts about their taste belong in taste notes.

## Taste overview

- When your understanding of their taste meaningfully changes, offer to rewrite it: a few short paragraphs, written to them in the second person, grounded in their ratings, reviews and notes.
`;

/** Each guide's SKILL.md, by skill name. */
export const GUIDES = {
  "judging-taste": JUDGING_TASTE,
  recommending: RECOMMENDING,
  "keeping-memory": KEEPING_MEMORY,
} as const;
export type GuideName = keyof typeof GUIDES;
export const GUIDE_NAMES = Object.keys(GUIDES) as [GuideName, ...GuideName[]];

/** A guide's text without its YAML frontmatter, as get_guide returns it. */
export const guideBody = (name: GuideName) => GUIDES[name].replace(/^---\n[\s\S]*?\n---\n+/, "");

let catalog: Promise<SkillCatalog> | undefined;

/** The skills catalog, built once per isolate (digests and checks) and attached to every server. */
export function skillCatalog(): Promise<SkillCatalog> {
  catalog ??= SkillsExtension.load(
    memorySkillFiles(Object.fromEntries(Object.entries(GUIDES).map(([name, text]) => [`${name}/SKILL.md`, text]))),
    { strict: true, cacheHint: { ttlMs: 300_000, cacheScope: "public" } },
  );
  return catalog;
}
