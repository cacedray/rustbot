import type { MapMeta } from "../../services/dashboardService";
import { gridRef } from "../../utils/mapMath";

// The frozen snapshot the landing hero draws.
//
// It is shaped exactly like what the live dashboard receives: a MapMeta with a
// monument list and a team roster, all in Rust WORLD coordinates. HeroMap then
// runs it through the same worldToImage math and the same .mm-* markers the
// live map uses, so the hero is the product's own map view rather than a
// drawing of one.
//
// Where the numbers come from: this is a REAL pull off Rustafied.com - EU Long
// - Large, taken 2026-07-31 through the same endpoint the dashboard calls
// (mapMeta). The geometry and monuments are that server's, unedited beyond
// rounding to whole world units. public/hero-map.jpg is the same wipe's map
// render, downscaled.
//
// The team and the tracked group are NOT real: positions of real players are
// exactly the thing this product keeps private, so the people on the hero are
// invented and placed on empty forest.
//
// The pull also carried 291 vending machines, 5 god rocks and the live heli and
// cargo positions. All of them are gone: Rust+ stopped sending shop and event
// markers, and this stack no longer calls rustmaps.com, so the dashboard draws
// none of them and the hero must not promise them.

export const HERO_META: MapMeta = {
  mapVersion: "hero",
  mapSize: 4500,
  imageWidth: 3250,
  imageHeight: 3250,
  oceanMargin: 500,
  background: "#0B3B4A",
  monuments: [
    { token: "harbor_display_name", x: 1011, y: 354 },
    { token: "ferryterminal", x: 600, y: 4025 },
    { token: "harbor_2_display_name", x: 2055, y: 273 },
    { token: "fishing_village_display_name", x: 2018, y: 4153 },
    { token: "large_fishing_village_display_name", x: 3174, y: 4154 },
    { token: "fishing_village_display_name", x: 264, y: 2984 },
    { token: "AbandonedMilitaryBase", x: 1382, y: 3485 },
    { token: "arctic_base_a", x: 2072, y: 784 },
    { token: "launchsite", x: 3209, y: 1671 },
    { token: "outpost", x: 1929, y: 1804 },
    { token: "train_yard_display_name", x: 2028, y: 2810 },
    { token: "excavator", x: 3662, y: 3941 },
    { token: "water_treatment_plant_display_name", x: 2497, y: 979 },
    { token: "airfield_display_name", x: 1423, y: 1360 },
    { token: "military_tunnels_display_name", x: 3758, y: 2237 },
    { token: "missile_silo_monument", x: 3851, y: 3418 },
    { token: "dome_monument_name", x: 1357, y: 2755 },
    { token: "junkyard_display_name", x: 537, y: 3669 },
    { token: "apartmentcomplex", x: 826, y: 1030 },
    { token: "stables_a", x: 889, y: 681 },
    { token: "mining_quarry_sulfur_display_name", x: 3971, y: 739 },
    { token: "mining_quarry_hqm_display_name", x: 4165, y: 3640 },
    { token: "sewer_display_name", x: 2233, y: 3864 },
    { token: "mining_quarry_stone_display_name", x: 3151, y: 2249 },
    { token: "stables_b", x: 2145, y: 2118 },
    { token: "satellite_dish_display_name", x: 2670, y: 3783 },
    { token: "power_plant_display_name", x: 3045, y: 3017 },
    { token: "jungle_ziggurat", x: 965, y: 2050 },
    { token: "swamp_c", x: 962, y: 3649 },
    { token: "mining_outpost_display_name", x: 2895, y: 695 },
    { token: "supermarket", x: 3605, y: 3306 },
    { token: "supermarket", x: 851, y: 2900 },
    { token: "mining_outpost_display_name", x: 777, y: 491 },
    { token: "gas_station", x: 1685, y: 2031 },
    { token: "mining_outpost_display_name", x: 3469, y: 1279 },
    { token: "gas_station", x: 1789, y: 1406 },
    { token: "supermarket", x: 2719, y: 2927 },
    { token: "radtown", x: 3600, y: 1942 },
    { token: "gas_station", x: 838, y: 2253 },
    { token: "underwater_lab", x: 3244, y: 117 },
    { token: "large_oil_rig", x: 2829, y: -350 },
    { token: "oil_rig_small", x: 4802, y: 832 },
    { token: "lighthouse_display_name", x: 516, y: 583 },
    { token: "lighthouse_display_name", x: 420, y: 1701 },
  ],
};

// public/hero-map.jpg is this render downscaled to 1800px square (the hero box
// is never wider than ~1200 css px, and the full-size file is a megabyte). The
// geometry above stays at the render's real size because only the RATIO of
// margin to width matters to worldToImage; this constant is just what the <img>
// tells the browser its intrinsic size is.
export const HERO_IMAGE_PX = 1800;

export interface HeroTeamMember {
  name: string;
  x: number;
  y: number;
  alive: boolean;
}

// Four invented teammates around an invented base, out in the forest north of
// Launch Site. mira is dead, which is what puts the skull on her label and the
// death line in the ticker.
//
// The patch was picked for clearance, not scenery: every position is on land
// and each one is ~300 world units clear of the nearest rock, monument and
// shop, because those three carry labels and the team's four names are the one
// thing on the hero that has to stay readable.
export const HERO_TEAM: HeroTeamMember[] = [
  { name: "jonte", x: 2705, y: 1920, alive: true },
  { name: "mira", x: 2837, y: 1864, alive: false },
  { name: "kez", x: 2743, y: 1759, alive: true },
  { name: "sil", x: 2825, y: 2018, alive: true },
];

// An invented tracked group. Groups are named after the grid cell they were
// pinned in, so the label is derived rather than typed.
export const HERO_GROUP = { x: 3860, y: 2620, online: 4, total: 6 };

const at = (p: { x: number; y: number }) => gridRef(p.x, p.y, HERO_META.mapSize);

// Each teammate's cell, keyed by name, for the roster panel in the demo
// section. Same derivation as HERO_GRID: move a marker on the map and the panel
// follows it.
export const HERO_TEAM_GRID: Record<string, string> = Object.fromEntries(
  HERO_TEAM.map((m) => [m.name, at(m)]),
);

// Grid cells the page's copy quotes. Reading them back off the markers is what
// keeps a demo reply and the map it refers to from disagreeing.
export const HERO_GRID = {
  group: at(HERO_GROUP),
};
