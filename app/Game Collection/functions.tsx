import { Collection, Document } from "mongodb";
import { unstable_cache } from "next/cache";
import clientPromise from "../../authDbConnection/mongo/page";
import { IoStarSharp } from "react-icons/io5";
import { User } from "../Constants/constants";
import { PostResult, Genre } from "../Constants/constants";

declare global {
  var _gamesDbInitialized: boolean | undefined;
  var _cachedGames: PostResult[] | null | undefined;
  var _lastUpdated: Date | null | undefined;
}

const basePosterUrl = process.env.POSTER_BASE_URL;
const apiPosterKey = process.env.POSTER_API_KEY;
const apiPosterUrl = `${basePosterUrl}?${apiPosterKey}`;

const getGameData = async (url: string, page: number) => {
  try {
    const fullUrl = `${url}&page=${page}`;
    console.log(`Fetching from RAWG API: ${fullUrl}`);
    const res = await fetch(fullUrl);
    if (!res.ok) {
      console.error(`RAWG API returned ${res.status} for URL: ${fullUrl}`);
      if (res.status === 404) {
        console.error(
          "This might indicate an invalid API key or changed API endpoint",
        );
      }
      throw new Error(`HTTP error! status: ${res.status}`);
    }
    const data = await res.json();
    if (!data || !data.results) {
      console.error("RAWG API returned invalid data structure:", data);
      throw new Error("Invalid data structure");
    }
    return data.results as PostResult[];
  } catch (error) {
    console.error("Error fetching game data:", error);
    throw error;
  }
};

const minimalGameProjection = {
  id: 1,
  released: 1,
  rating: 1,
  ratings_count: 1,
  tba: 1,
  parent_platforms: 1,
  genres: 1,
  slug: 1,
  name: 1,
  background_image: 1,
  rating_top: 1,
  metacritic: 1,
  description_raw: 1,
  esrb_rating: 1,
};

const normalizeGameDocument = (game: any): PostResult => ({
  ...game,
  _id: game._id?.toString(),
});

const MIN_RELEASE_DATE = new Date("2000-01-01");
const MAX_STORED_GAMES = 2000;
const MAINSTREAM_MIN_RATING = 3; //3.8
const MAINSTREAM_MIN_METACRITIC = 40; //20
const MAINSTREAM_MIN_RATINGS = 10; //15
const RANGE_PAGE_SIZE = 40;

const EDITION_KEYWORDS = [
  "director's cut",
  "directors cut",
  "definitive edition",
  "remastered",
  "enhanced edition",
  "royal edition",
  "complete edition",
  "game of the year",
  "goty edition",
  "anniversary edition",
  "deluxe edition",
  "ultimate edition",
  "legendary edition",
  "gold edition",
  "expanded edition",
  "extended edition",
  "redux",
  "remaster",
  "pc port",
];

const getValidGameFilter = () => ({
  released: {
    $gte: "2000-01-01",
    $lte: new Date().toISOString().split("T")[0],
  },
  tba: { $ne: true },
});

const parseDateString = (value?: string) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const isEditionVariant = (game: Partial<PostResult>): boolean => {
  if (!game.name) return false;
  const lower = game.name.toLowerCase();
  return EDITION_KEYWORDS.some((kw) => lower.includes(kw));
};

const isAdultGame = (game: Partial<PostResult>): boolean => {
  return (game as any).esrb_rating?.slug === "adults-only";
};

const EXCLUDED_GENRE_SLUGS = ["simulation", "casual", "puzzle"];

const hasExcludedGenre = (game: Partial<PostResult>): boolean => {
  if (!game.genres || !Array.isArray(game.genres)) return false;
  return game.genres.some((g) => EXCLUDED_GENRE_SLUGS.includes(g.slug));
};

const isGameReleasedAndInRange = (game: Partial<PostResult>) => {
  if (game.tba === true) return false;
  const releaseDate = parseDateString(game.released);
  if (!releaseDate) return false;
  const today = new Date();
  if (releaseDate > today) return false;
  return releaseDate >= MIN_RELEASE_DATE && releaseDate <= new Date();
};

// Shared quality filter — also used by the search dropdown (/api/searchGames)
export const isMainstreamGame = (game: Partial<PostResult>) => {
  if (!isGameReleasedAndInRange(game)) return false;
  if (isEditionVariant(game)) return false;
  if (isAdultGame(game)) return false;
  if (hasExcludedGenre(game)) return false;
  const rating = Number(game.rating ?? 0);
  const metacritic = Number(game.metacritic ?? 0);
  const ratingCount = Number(game.ratings_count ?? 0);

  if (ratingCount < MAINSTREAM_MIN_RATINGS) return false;
  return (
    rating >= MAINSTREAM_MIN_RATING || metacritic >= MAINSTREAM_MIN_METACRITIC
  );
};

let cachedGames: PostResult[] | null =
  process.env.NODE_ENV !== "production" ? (global._cachedGames ?? null) : null;
let lastUpdated: Date | null =
  process.env.NODE_ENV !== "production" ? (global._lastUpdated ?? null) : null;

// Layer 1 — Seeding: reads quality games from DB for display
export const getAllGames = async (): Promise<PostResult[]> => {
  const gameCollection = await getGamesCollection();
  const docs = (await gameCollection
    .find<PostResult>({ ...getValidGameFilter() })
    .project(minimalGameProjection)
    .toArray()) as PostResult[];
  return docs.map(normalizeGameDocument).filter(isMainstreamGame);
};

const MEMORY_CACHE_TTL_MS = 60 * 60 * 1000; // re-read the DB at most hourly
const RECENT_REFRESH_INTERVAL_MS = 12 * 60 * 60 * 1000; // hit RAWG at most twice a day

const upsertGames = async (
  gameCollection: Collection<Document>,
  games: PostResult[],
) => {
  if (!games.length) return;
  await gameCollection.bulkWrite(
    games.map((game) => ({
      updateOne: {
        filter: { id: game.id },
        // List results never carry description_raw, so enriched fields survive
        update: { $set: { ...game } },
        upsert: true,
      },
    })),
    { ordered: false },
  );
};

// Layer 1a — Keeps new releases flowing in regardless of the storage cap.
// Pulls this year's and last year's most-added games from RAWG and upserts
// them (also refreshing their ratings). Gated through a DB timestamp so
// serverless cold starts don't each call RAWG.
const refreshRecentGames = async (gameCollection: Collection<Document>) => {
  const client = await clientPromise;
  const meta = client.db().collection("games_meta");
  const state = await meta.findOne({ key: "recent-refresh" });
  const now = new Date();
  if (
    state?.at &&
    now.getTime() - new Date(state.at).getTime() < RECENT_REFRESH_INTERVAL_MS
  ) {
    return;
  }
  // Claim the slot first so parallel requests don't refresh at the same time
  await meta.updateOne(
    { key: "recent-refresh" },
    { $set: { at: now } },
    { upsert: true },
  );

  const year = now.getFullYear();
  const today = now.toISOString().split("T")[0];
  const ranges = [
    { dates: `${year}-01-01,${today}`, pages: 6 },
    { dates: `${year - 1}-01-01,${year - 1}-12-31`, pages: 3 },
  ];

  let total = 0;
  for (const { dates, pages } of ranges) {
    for (let page = 1; page <= pages; page += 1) {
      const url = `${apiPosterUrl}&dates=${dates}&ordering=-added&page_size=${RANGE_PAGE_SIZE}`;
      const results = await getGameData(url, page);
      const mainstream = results.filter(isMainstreamGame);
      await upsertGames(gameCollection, mainstream);
      total += mainstream.length;
      if (results.length < RANGE_PAGE_SIZE) break;
    }
  }
  console.log(`Recent games refresh: upserted ${total} games`);
};

const BACKFILL_PAGES_PER_RANGE = 20;

// Layer 1b — Historical backfill, run only from the cron route.
// Progress (date range + page) is stored in games_meta, so every run resumes
// where the previous one stopped instead of re-fetching the same pages, and
// it stops for good once all ranges are walked or the cap is reached.
// Returns the number of games inserted.
const backfillHistoricalGames = async (
  gameCollection: Collection<Document>,
  deadline: number,
) => {
  const client = await clientPromise;
  const meta = client.db().collection("games_meta");
  const state = await meta.findOne({ key: "backfill" });
  if (state?.done) return 0;

  // Count every stored game (not the mainstream-filtered list), otherwise
  // the count can stay under the cap forever
  let remainingSpace = Math.max(
    0,
    MAX_STORED_GAMES - (await gameCollection.countDocuments()),
  );

  const lastYear = new Date().getFullYear();
  const dateRanges: string[] = [];
  for (let year = 2000; year <= lastYear; year += 5) {
    const endYear = Math.min(year + 4, lastYear);
    dateRanges.push(`${year}-01-01,${endYear}-12-31`);
  }
  dateRanges.reverse();

  let rangeIndex: number = state?.rangeIndex ?? 0;
  let page: number = state?.page ?? 1;
  let inserted = 0;

  while (
    rangeIndex < dateRanges.length &&
    remainingSpace > 0 &&
    Date.now() < deadline
  ) {
    const dateRange = dateRanges[rangeIndex];
    const url = `${apiPosterUrl}&dates=${dateRange}&ordering=-added&page_size=${RANGE_PAGE_SIZE}`;
    const results = await getGameData(url, page);

    const mainstream = results.filter(isMainstreamGame);
    const existingIds = new Set(
      (
        await gameCollection
          .find({ id: { $in: mainstream.map((g) => g.id) } })
          .project({ id: 1 })
          .toArray()
      ).map((d) => d.id),
    );
    const toInsert = mainstream
      .filter((g) => !existingIds.has(g.id))
      .slice(0, remainingSpace);

    if (toInsert.length) {
      await upsertGames(gameCollection, toInsert);
      remainingSpace -= toInsert.length;
      inserted += toInsert.length;
      console.log(
        `Backfill: inserted ${toInsert.length} games for ${dateRange} page ${page}`,
      );
    }

    // Advance the cursor
    if (results.length < RANGE_PAGE_SIZE || page >= BACKFILL_PAGES_PER_RANGE) {
      rangeIndex += 1;
      page = 1;
    } else {
      page += 1;
    }
  }

  const done = rangeIndex >= dateRanges.length || remainingSpace <= 0;
  await meta.updateOne(
    { key: "backfill" },
    { $set: { rangeIndex, page, done, at: new Date() } },
    { upsert: true },
  );
  return inserted;
};

// Called ONLY by the cron route (/api/cron/sync-games), never during a page
// request — RAWG calls are slow and used to make /games time out.
export const syncGamesFromRawg = async (timeBudgetMs: number) => {
  const deadline = Date.now() + timeBudgetMs;
  const gameCollection = await getGamesCollection();
  const result = { recent: "ok", backfilled: 0, backfill: "ok" };

  try {
    await refreshRecentGames(gameCollection);
  } catch (error) {
    console.error("Recent games refresh failed:", error);
    result.recent = "failed";
  }
  try {
    result.backfilled = await backfillHistoricalGames(gameCollection, deadline);
  } catch (error) {
    console.error("Historical backfill failed:", error);
    result.backfill = "failed";
  }

  // Drop this instance's in-memory copy so it picks up the new games
  cachedGames = null;
  lastUpdated = null;
  return result;
};

let inflightSeed: Promise<PostResult[]> | null = null;

// Read-only: one DB query, no external API calls
const loadAndSeedGames = async (): Promise<PostResult[]> => {
  // Sort BEFORE anything is cached, so the newest games always come first
  const games = sortGamesByRelease(await getAllGames());
  cachedGames = games;
  lastUpdated = new Date();
  if (process.env.NODE_ENV !== "production") {
    global._cachedGames = cachedGames;
    global._lastUpdated = lastUpdated;
  }
  console.log(`Total games available: ${games.length}`);
  return games;
};

// Layer 1 — Seeding entry point used by the main games page
export const seedGamesDB = async (): Promise<PostResult[]> => {
  if (
    cachedGames &&
    lastUpdated &&
    Date.now() - lastUpdated.getTime() < MEMORY_CACHE_TTL_MS
  ) {
    return cachedGames;
  }
  if (!inflightSeed) {
    inflightSeed = loadAndSeedGames().finally(() => {
      inflightSeed = null;
    });
  }
  return inflightSeed;
};

export const sortGamesByRelease = (games: PostResult[]) => {
  return games.sort((a, b) => {
    const dateA = new Date(a.released);
    const dateB = new Date(b.released);
    return dateB.getTime() - dateA.getTime() || a.name.localeCompare(b.name);
  });
};

export const extractGenres = (games: PostResult[]): Genre[] => {
  const genreMap = new Map<number, Genre>();
  games.forEach((game) => {
    if (game.genres && Array.isArray(game.genres)) {
      game.genres.forEach((genre) => {
        if (!genreMap.has(genre.id)) genreMap.set(genre.id, genre);
      });
    }
  });
  return Array.from(genreMap.values());
};

export const getCachedGenres = unstable_cache(
  async () => {
    const games = await getAllGames();
    return extractGenres(games);
  },
  ["all-genres"],
  { revalidate: 3600 },
);

// Layer 2 — Enrichment: fetches full details for a single game and stores in DB
const enrichGame = async (game: PostResult) => {
  try {
    if (hasFullDetails(game)) return game;

    const gameCollection = await getGamesCollection();
    const existingGame = await gameCollection.findOne<PostResult>({
      id: game.id,
    });
    if (existingGame && existingGame.description_raw) {
      return normalizeGameDocument({ ...existingGame, ...game });
    }

    const gameRes = await fetch(`${basePosterUrl}/${game.id}?${apiPosterKey}`);
    if (!gameRes.ok) {
      throw new Error(`HTTP error! status: ${gameRes.status}`);
    }

    const gameData = await gameRes.json();
    const detailedGame = {
      ...game,
      ...gameData,
      _id: existingGame?._id?.toString() || game._id,
    };

    await gameCollection.updateOne(
      { id: game.id },
      { $set: { ...gameData, id: gameData.id } },
      { upsert: true },
    );

    return normalizeGameDocument(detailedGame as PostResult);
  } catch (error) {
    console.error("Error enriching game:", error);
    throw error;
  }
};

// Layer 2 — Enrichment: lazily fetches and stores full details for a batch of games
export const enrichGames = async (
  games: PostResult[],
): Promise<PostResult[]> => {
  if (!games.length) return [];
  const gameCollection = await getGamesCollection();
  const ids = games.map((g) => g.id);
  const existingDocs = await gameCollection
    .find<PostResult>({ id: { $in: ids } })
    .toArray();
  const docMap = new Map(
    existingDocs.map((d) => [d.id, normalizeGameDocument(d)]),
  );
  return Promise.all(
    games.map((game) => {
      const doc = docMap.get(game.id);
      if (doc?.description_raw) return doc;
      return enrichGame(game);
    }),
  );
};

const platformIds: { [key: string]: number } = {
  pc: 1,
  playstation: 2,
  xbox: 3,
  nintendo: 7,
};

export const getGamesCollection = async (): Promise<Collection<Document>> => {
  try {
    const client = await clientPromise;
    const db = client.db();
    const collection = db.collection("games");
    if (!global._gamesDbInitialized) {
      global._gamesDbInitialized = true;
      await collection.createIndex(
        { id: 1 },
        { unique: true, background: true },
      );
      await collection.createIndex({ slug: 1 }, { background: true });
      await collection.createIndex({ released: 1 }, { background: true });
      await collection.createIndex({ "genres.slug": 1 }, { background: true });
      await collection.createIndex(
        { "parent_platforms.platform.id": 1 },
        { background: true },
      );
    }
    return collection;
  } catch (error) {
    console.error("Error getting games collection:", error);
    throw error;
  }
};

// Layer 3 — Read: DB queries with optional in-memory sort applied by the caller
export const getGamesByPlatform = async (name: string) => {
  const platformId = platformIds[name.toLowerCase()];
  if (!platformId) {
    throw new Error(`Invalid platform name: ${name}`);
  }

  const gameCollection = await getGamesCollection();
  const filteredGames = (await gameCollection
    .find<PostResult>({
      ...getValidGameFilter(),
      "parent_platforms.platform.id": platformId,
    })
    .project(minimalGameProjection)
    .toArray()) as PostResult[];

  return filteredGames.map(normalizeGameDocument).filter(isMainstreamGame);
};

export const getGamesByGenre = async (slug: string) => {
  const gameCollection = await getGamesCollection();
  const filteredGames = (await gameCollection
    .find<PostResult>({
      ...getValidGameFilter(),
      "genres.slug": slug,
    })
    .project(minimalGameProjection)
    .toArray()) as PostResult[];

  return filteredGames.map(normalizeGameDocument).filter(isMainstreamGame);
};

export const getGamesByPlatformAndGenre = async (
  name: string,
  slug: string,
) => {
  const platformId = platformIds[name.toLowerCase()];
  if (!platformId) {
    throw new Error(`Invalid platform name: ${name}`);
  }

  const gameCollection = await getGamesCollection();
  const filteredGames = (await gameCollection
    .find<PostResult>({
      ...getValidGameFilter(),
      "parent_platforms.platform.id": platformId,
      "genres.slug": slug,
    })
    .project(minimalGameProjection)
    .toArray()) as PostResult[];

  return filteredGames.map(normalizeGameDocument).filter(isMainstreamGame);
};

// Same rules as isMainstreamGame, expressed as a Mongo filter so the DB does
// the filtering/sorting/paging and we never download the whole collection
const EDITION_REGEX = new RegExp(
  EDITION_KEYWORDS.map((kw) => kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(
    "|",
  ),
  "i",
);

const buildGameFilter = (platform?: string, genre?: string) => {
  const filter: Record<string, any> = {
    ...getValidGameFilter(),
    name: { $not: EDITION_REGEX },
    "esrb_rating.slug": { $ne: "adults-only" },
    ratings_count: { $gte: MAINSTREAM_MIN_RATINGS },
    $or: [
      { rating: { $gte: MAINSTREAM_MIN_RATING } },
      { metacritic: { $gte: MAINSTREAM_MIN_METACRITIC } },
    ],
  };
  // Both conditions target genres.slug, so combine them with $and
  const genreConds: Record<string, any>[] = [
    { "genres.slug": { $nin: EXCLUDED_GENRE_SLUGS } },
  ];
  if (genre) genreConds.push({ "genres.slug": genre });
  filter.$and = genreConds;

  if (platform) {
    const platformId = platformIds[platform.toLowerCase()];
    if (!platformId) throw new Error(`Invalid platform name: ${platform}`);
    filter["parent_platforms.platform.id"] = platformId;
  }
  return filter;
};

const SORTS: Record<string, Record<string, 1 | -1>> = {
  "name-first": { name: 1 },
  "rating-first": { rating: -1, name: 1 },
  default: { released: -1, name: 1 },
};

// One page of games + the total count, fetched directly from Mongo
export const getGamesPage = async ({
  platform,
  genre,
  sort,
  page,
  pageSize,
}: {
  platform?: string;
  genre?: string;
  sort?: string;
  page: number;
  pageSize: number;
}): Promise<{ games: PostResult[]; total: number }> => {
  const gameCollection = await getGamesCollection();
  const filter = buildGameFilter(platform, genre);
  const safePage = Math.max(1, page || 1);

  const [docs, total] = await Promise.all([
    gameCollection
      .find<PostResult>(filter)
      .project(minimalGameProjection)
      .sort(SORTS[sort ?? ""] ?? SORTS.default)
      .collation({ locale: "en" })
      .skip((safePage - 1) * pageSize)
      .limit(pageSize)
      .toArray(),
    gameCollection.countDocuments(filter),
  ]);

  return { games: (docs as PostResult[]).map(normalizeGameDocument), total };
};

// Distinct genres across mainstream games (optionally for one platform),
// computed in Mongo and cached for an hour
export const getGenres = unstable_cache(
  async (platform?: string): Promise<Genre[]> => {
    const gameCollection = await getGamesCollection();
    const rows = await gameCollection
      .aggregate([
        { $match: buildGameFilter(platform) },
        { $unwind: "$genres" },
        {
          $group: {
            _id: "$genres.id",
            name: { $first: "$genres.name" },
            slug: { $first: "$genres.slug" },
          },
        },
        { $sort: { name: 1 } },
      ])
      .toArray();
    return rows.map((r) => ({ id: r._id, name: r.name, slug: r.slug }) as Genre);
  },
  ["games-genres"],
  { revalidate: 3600 },
);

// Only the slugs, for the sitemap
export const getAllGameSlugs = async (): Promise<string[]> => {
  const gameCollection = await getGamesCollection();
  const docs = await gameCollection
    .find(buildGameFilter())
    .project({ slug: 1, _id: 0 })
    .toArray();
  return docs.map((d) => d.slug).filter(Boolean);
};

export const paginateGames = (
  games: PostResult[],
  page: number,
  pageSize: number,
) => {
  const start = (page - 1) * pageSize;
  const end = start + pageSize;
  return games.slice(start, end);
};

const hasFullDetails = (game: PostResult) => {
  return Boolean(
    game.description_raw &&
    game.parent_platforms &&
    game.genres &&
    game.slug &&
    game.background_image,
  );
};

export const formatCount = (rating_count: number) => {
  let newNum;
  if (rating_count >= 1000) newNum = (rating_count / 1000).toFixed(1) + "K";
  else return rating_count;
  return newNum;
};

export const renderStarRating = (rating: number) => {
  const stars: JSX.Element[] = [];
  const whole = Math.floor(rating);
  const remainder = rating - whole;
  const percentage_r = `${remainder * 100}%`;

  const getColor = (rating: number) => {
    if (rating < 3) return "darkorange";
    if (rating < 4) return "#C4B454";
    return "darkgreen";
  };

  const color = getColor(rating);

  for (let i = 0; i < whole; i++) {
    stars.push(
      <IoStarSharp
        key={i}
        style={{ background: color, fontSize: "24px", padding: "2px" }}
      />,
    );
  }

  if (remainder > 0) {
    stars.push(
      <IoStarSharp
        key="partial"
        style={{
          background: `linear-gradient(to right, ${color} ${percentage_r}, grey ${percentage_r})`,
          fontSize: "24px",
          padding: "2px",
        }}
      />,
    );
  }

  while (stars.length < 5) {
    stars.push(
      <IoStarSharp
        key={stars.length}
        style={{ background: "grey", fontSize: "24px", padding: "2px" }}
      />,
    );
  }

  return stars;
};

export const searchGames = async (query: string): Promise<PostResult[]> => {
  const gameCollection = await getGamesCollection();
  const normalized = query
    .replace(/[^\w\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const words = normalized.split(/\s+/).filter(Boolean);
  const wordPatterns = words.map((word) => {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return escaped.split("").join("[\\s\\-'’‘.:]*");
  });
  const flexibleRegex = wordPatterns.join("[\\s:,\\-.'’‘]*");
  const docs = (await gameCollection
    .find<PostResult>({
      name: { $regex: flexibleRegex, $options: "i" },
      ...getValidGameFilter(),
      $or: [
        { esrb_rating: null },
        { esrb_rating: { $exists: false } },
        { "esrb_rating.slug": { $ne: "adults-only" } },
      ],
    })
    .project(minimalGameProjection)
    .toArray()) as PostResult[];

  const stripPunct = (s: string) =>
    s.toLowerCase().replace(/[\s\-'’‘.:,]+/g, "");
  const q = stripPunct(normalized);
  const sorted = docs.sort((a, b) => {
    const aName = stripPunct(a.name);
    const bName = stripPunct(b.name);
    const aExact = aName === q;
    const bExact = bName === q;
    if (aExact !== bExact) return aExact ? -1 : 1;
    const aStarts = aName.startsWith(q);
    const bStarts = bName.startsWith(q);
    if (aStarts !== bStarts) return aStarts ? -1 : 1;
    return 0;
  });

  return sorted.filter(isMainstreamGame).map(normalizeGameDocument);
};

export const getGameBySlug = async (name: string) => {
  const gameCollection = await getGamesCollection();

  const existingGame = await gameCollection.findOne<PostResult>({ slug: name });
  if (existingGame && existingGame.description_raw) {
    return normalizeGameDocument(existingGame);
  }

  const res = await fetch(`${basePosterUrl}/${name}?${apiPosterKey}`);
  if (!res.ok) {
    throw new Error(`Failed to fetch game info: ${res.statusText}`);
  }

  const data = await res.json();
  await gameCollection.updateOne(
    { id: data.id },
    { $set: { ...data, id: data.id } },
    { upsert: true },
  );

  return normalizeGameDocument({ ...data } as PostResult);
};

export const getUserReviews = async (allUsers: User[], gameId: number) => {
  const gameReviews = allUsers
    ?.flatMap((user) =>
      (user.user_reviews || []).map((review) => ({
        ...review,
        username: user.username || user.name,
      })),
    )
    .filter((review) => review.gameId === gameId)
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

  return gameReviews;
};

export async function getScreenshots(slug: string) {
  try {
    const res = await fetch(
      `${basePosterUrl}/${slug}/screenshots?${apiPosterKey}`,
      { next: { revalidate: 86400 } },
    );

    if (!res.ok) {
      throw new Error(`Failed to fetch screenshots: ${res.statusText}`);
    }

    const data = await res.json();
    return data.results;
  } catch (error) {
    console.error("Error fetching screenshots:", error);
    return undefined;
  }
}

// export async function getRelatedGames(id: number) {
//   try {
//     const res = await fetch(
//       `${basePosterUrl}/${id}/game-series?${apiPosterKey}`,
//       { next: { revalidate: 86400 } },
//     );

//     if (!res.ok) {
//       throw new Error(
//         `Failed to fetch games from the same series: ${res.statusText}`,
//       );
//     }

//     const data = await res.json();
//     console.log(data.results);
//     return data.results;
//   } catch (error) {
//     console.error("Error fetching games from the same series:", error);
//     return undefined;
//   }
// }
