import React from "react";
import type { Metadata } from "next";
import Buttons from "@/app/Components/Game-components/Buttons";
import MainPage from "@/app/Components/Game-components/MainPage";
import NavBar from "@/app/Components/Game-components/NavBar";
import { pageSize } from "@/app/Constants/constants";
import {
  searchGames,
  paginateGames,
  extractGenres,
  getGamesPage,
  getGenres,
} from "@/app/Game Collection/functions";
import type { PostResult, Genre } from "@/app/Constants/constants";
import Sort from "@/app/Components/Game-components/Sort";
import Genres from "@/app/Components/Game-components/Genres";
import GameList from "@/app/Components/Game-components/GameList";
import Footer from "@/app/Components/Footer";

interface PageProps {
  params: { page: string };
  searchParams: { console?: string; genre?: string; sort?: string; search?: string };
}

const PLATFORM_NAMES: Record<string, string> = {
  pc: "PC",
  playstation: "PlayStation",
  xbox: "Xbox",
  nintendo: "Nintendo",
};

export async function generateMetadata({
  params,
  searchParams,
}: PageProps): Promise<Metadata> {
  const page = Number(params.page) || 1;
  const platform = searchParams.console
    ? PLATFORM_NAMES[searchParams.console] ?? searchParams.console
    : null;
  const base = platform ? `${platform} Games` : "All Games";
  return {
    title: page > 1 ? `${base} – Page ${page}` : base,
    // Sorted/filtered/search variants point to the plain page so Google
    // doesn't index dozens of near-duplicates; search results aren't indexed
    alternates: { canonical: `/games/page/${page}` },
    robots: searchParams.search ? { index: false, follow: true } : undefined,
  };
}

const Posts = async ({ params, searchParams }: PageProps) => {
  try {
    const consoleName = searchParams.console;
    const genre = searchParams.genre;
    const sort = searchParams.sort;
    const search = searchParams.search;
    const page = Number(params.page);

    let paginatedGames: PostResult[];
    let total: number;
    let genres: Genre[];

    if (search) {
      // Search returns a small, relevance-ordered list — page it in memory
      let gameData = await searchGames(search);
      if (sort === "name-first") {
        gameData = gameData.slice().sort((a, b) => a.name.localeCompare(b.name));
      } else if (sort === "rating-first") {
        gameData = gameData.slice().sort((a, b) => b.rating - a.rating);
      }
      paginatedGames = paginateGames(gameData, page, pageSize);
      total = gameData.length;
      genres = extractGenres(gameData);
    } else {
      // Filtering, sorting and paging all happen in Mongo
      const [result, genreList] = await Promise.all([
        getGamesPage({ platform: consoleName, genre, sort, page, pageSize }),
        // With a genre selected, list every genre so the user can switch
        getGenres(genre ? undefined : consoleName),
      ]);
      paginatedGames = result.games;
      total = result.total;
      genres = genreList;
    }

    return (
      <div>
        <MainPage>
          <NavBar />
          <div className="flex w-full items-center gap-3 justify-center">
            <Sort consoleName={consoleName} genre={genre} />
            <Genres genres={genres} consoleName={consoleName} />
          </div>
          <GameList paginatedGames={paginatedGames} />
          <Buttons
            link="/games/page"
            page={page}
            gamesLength={total}
            consoleName={consoleName}
            genre={genre}
            sort={sort}
            searchQuery={search}
          />
          <Footer />
        </MainPage>
      </div>
    );
  } catch (error) {
    console.log("Error fetching render:", error);
    return <div>Error fetching game data</div>;
  }
};

export default Posts;
