import type { DashboardVendy, MapMeta } from "../../services/dashboardService";
import { gridRef } from "../../utils/mapMath";

// The frozen snapshot the landing hero draws.
//
// It is shaped exactly like what the live dashboard receives: a MapMeta with a
// monument list, a vendy list, an events block and a team roster, all in Rust
// WORLD coordinates. HeroMap then runs it through the same worldToImage math
// and the same .mm-* markers the live map uses, so the hero is the product's
// own map view rather than a drawing of one.
//
// Where the numbers come from: every position was read off public/hero-map.jpg
// in image pixels and converted with the standard Rust geometry below, so a
// marker sits on the thing it names. Monument tokens are the real
// getMap tokens, which is what makes monumentNames.ts label them.
//
//   world x = (px - oceanMargin) / span * mapSize
//   world y = (imageHeight - oceanMargin - py) / span * mapSize
//   span    = imageWidth - 2 * oceanMargin
//
// Nothing here moves. A patrol heli parked over a monument and a cargo ship
// tied up at the harbour are both ordinary sights in game, and a still frame
// cannot put either one somewhere it could not be.

export const HERO_META: MapMeta = {
  mapVersion: "hero",
  mapSize: 4250,
  imageWidth: 1800,
  imageHeight: 1800,
  oceanMargin: 200,
  background: null,
  monuments: [
    { token: "ferryterminal", x: 2022, y: 3640 },
    { token: "lighthouse_display_name", x: 3121, y: 3710 },
    { token: "mining_quarry_sulfur_display_name", x: 2702, y: 3233 },
    { token: "supermarket", x: 944, y: 2769 },
    { token: "water_treatment_plant_display_name", x: 2383, y: 2732 },
    { token: "junkyard_display_name", x: 3594, y: 3139 },
    { token: "ranch_display_name", x: 3476, y: 2984 },
    { token: "harbor_display_name", x: 3667, y: 2580 },
    { token: "mining_quarry_stone_display_name", x: 820, y: 2344 },
    { token: "outpost", x: 1967, y: 2192 },
    { token: "bandit_camp", x: 996, y: 1979 },
    { token: "launchsite", x: 1214, y: 1427 },
    { token: "mining_outpost_display_name", x: 704, y: 1123 },
    { token: "train_yard_display_name", x: 2596, y: 1047 },
    { token: "mining_quarry_hqm_display_name", x: 1366, y: 1038 },
    { token: "gas_station", x: 2222, y: 1078 },
    { token: "harbor_2_display_name", x: 3133, y: 510 },
  ],
};

// Shops. The ten at Outpost and the six at Bandit Camp are the safe-zone
// machines every server has, which is why they stack into one counted dot at
// this zoom; the rest are player shops out on the map.
export const HERO_VENDYS: DashboardVendy[] = [
  { id: 40100, x: 2049, y: 2119, name: "Outpost", outOfStock: false },
  { id: 40113, x: 2058, y: 2098, name: "Outpost", outOfStock: false },
  { id: 40126, x: 2034, y: 2098, name: "Outpost", outOfStock: false },
  { id: 40139, x: 2016, y: 2086, name: "Outpost", outOfStock: false },
  { id: 40152, x: 2010, y: 2107, name: "Outpost", outOfStock: false },
  { id: 40165, x: 1991, y: 2119, name: "Outpost", outOfStock: false },
  { id: 40178, x: 2010, y: 2131, name: "Outpost", outOfStock: false },
  { id: 40191, x: 2016, y: 2152, name: "Outpost", outOfStock: false },
  { id: 40204, x: 2034, y: 2140, name: "Outpost", outOfStock: false },
  { id: 40217, x: 2058, y: 2140, name: "Outpost", outOfStock: false },
  { id: 40230, x: 1050, y: 1909, name: "Bandit Camp", outOfStock: false },
  { id: 40243, x: 1035, y: 1882, name: "Bandit Camp", outOfStock: false },
  { id: 40256, x: 1014, y: 1906, name: "Bandit Camp", outOfStock: false },
  { id: 40269, x: 999, y: 1934, name: "Bandit Camp", outOfStock: false },
  { id: 40282, x: 1029, y: 1940, name: "Bandit Camp", outOfStock: false },
  { id: 40295, x: 1062, y: 1940, name: "Bandit Camp", outOfStock: false },
  { id: 40308, x: 1518, y: 2732, name: "gunsmith", outOfStock: false },
  { id: 40321, x: 2884, y: 2125, name: "cheap sulfur", outOfStock: false },
  { id: 40334, x: 2064, y: 1791, name: "bulk wood", outOfStock: false },
  { id: 40347, x: 3339, y: 1366, name: "meds + food", outOfStock: true },
  { id: 40360, x: 1882, y: 3476, name: "boom shop", outOfStock: false },
];

export interface HeroTeamMember {
  name: string;
  x: number;
  y: number;
  alive: boolean;
}

// Four online teammates around their base. mira is dead, which is what puts
// the skull on her label and the death line in the ticker.
export const HERO_TEAM: HeroTeamMember[] = [
  { name: "jonte", x: 1530, y: 2325, alive: true },
  { name: "mira", x: 1633, y: 2289, alive: false },
  { name: "kez", x: 1566, y: 2204, alive: true },
  { name: "sil", x: 1676, y: 2392, alive: true },
];

export const HERO_HELI = { x: 2884, y: 2429 };
// Tied up in the bay off Harbor, far enough out that its label clears the
// monument's.
export const HERO_CARGO = { x: 3831, y: 2374 };

// A tracked enemy group. Groups are named after the grid cell they were
// pinned in, so the label is derived rather than typed.
export const HERO_GROUP = { x: 2793, y: 1715, online: 4, total: 6 };

const at = (p: { x: number; y: number }) => gridRef(p.x, p.y, HERO_META.mapSize);

// Grid cells the hero copy quotes. Reading them back off the markers is what
// keeps the ticker honest when a marker moves.
export const HERO_GRID = {
  heli: at(HERO_HELI),
  cargo: at(HERO_CARGO),
  group: at(HERO_GROUP),
  mira: at(HERO_TEAM[1]),
  shop: at(HERO_VENDYS[18]),
  outpost: at(HERO_META.monuments[9]),
};
