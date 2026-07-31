import type { DashboardVendy, MapMeta, RustmapsMonument } from "../../services/dashboardService";
import { gridRef } from "../../utils/mapMath";

// The frozen snapshot the landing hero draws.
//
// It is shaped exactly like what the live dashboard receives: a MapMeta with a
// monument list, a shop list, map features, an events block and a team roster,
// all in Rust WORLD coordinates. HeroMap then runs it through the same
// worldToImage math and the same .mm-* markers the live map uses, so the hero
// is the product's own map view rather than a drawing of one.
//
// Where the numbers come from: this is a REAL pull off Rustafied.com - EU Long
// - Large, taken 2026-07-31 through the same endpoints the dashboard calls
// (mapMeta, the marker feed's shops, and the RustMaps feature list behind the
// wells/god-rocks toggles). Geometry, monuments, 291 vending machines and
// 34 god rocks are that server's, unedited beyond rounding to whole world
// units. public/hero-map.jpg is the same wipe's map render, downscaled.
//
// What is NOT real, and why:
//   * The team, the tracked group and the patrol helicopter. Positions of real
//     players are exactly the thing this product keeps private, so the people
//     on the hero are invented and placed on empty forest.
//   * Shop names are dropped. Nothing on the hero renders them, and a player
//     writes whatever they like on a vending machine.
// The cargo ship is where it actually was at pull time.
//
// The pull also carried eight water wells. They are not here: wells and rocks
// are separate toggles on the live map for a reason, and both at once was more
// than one still frame carries.
//
// Nothing here moves. A patrol heli over the forest and a cargo ship out in the
// north-east water are both ordinary sights, and a still frame cannot put
// either one somewhere it could not be.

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

// Every vending machine the server was advertising, as [x, y]. Ids are
// positional rather than the game's entity ids: the hero never opens a sell
// order, and entity ids are re-keyed on every server restart anyway.
const SHOP_POINTS: [number, number][] = [
  [1959, 1810], [1955, 1783], [1962, 1822], [1948, 1796], [1900, 1798], [267, 2988], [1919,
  1758], [1940, 1799], [2008, 4175], [1927, 1785], [2129, 2128], [2023, 4148], [1960, 1834],
  [3176, 4159], [1954, 1776], [3080, 3795], [2360, 1218], [3173, 4160], [1901, 1800], [1953,
  1774], [258, 2973], [894, 668], [1927, 1772], [252, 2984], [3190, 4146], [1953, 1836],
  [2013, 4164], [1031, 709], [3980, 1860], [3401, 3797], [3398, 3795], [3287, 3877], [3397,
  3801], [3983, 1871], [3396, 3795], [1030, 712], [1038, 715], [241, 2223], [348, 2231],
  [846, 772], [3015, 3815], [357, 2231], [3133, 3865], [2284, 766], [3132, 3841], [1031,
  709], [3400, 3793], [3391, 3800], [893, 769], [3975, 1863], [3400, 3802], [1060, 780],
  [3396, 3803], [4065, 2185], [3391, 3798], [3261, 3177], [1040, 709], [3396, 3795], [3393,
  3795], [3399, 3797], [3397, 3803], [3056, 3795], [3398, 3795], [1028, 712], [3397, 3793],
  [1047, 1089], [3398, 3800], [2326, 818], [1051, 1078], [3270, 3179], [1109, 1207], [3097,
  3860], [1062, 781], [3386, 3798], [1028, 712], [3975, 1863], [3182, 3887], [1956, 1072],
  [3400, 3792], [3401, 3800], [3393, 3802], [887, 1226], [3980, 1860], [3399, 3795], [1032,
  718], [3400, 3800], [3400, 3798], [3401, 3797], [3222, 3814], [3400, 3800], [2362, 1211],
  [3398, 3802], [348, 2234], [1058, 778], [2286, 765], [3398, 3795], [775, 2470], [3398,
  3797], [3400, 3798], [3270, 3177], [357, 2234], [3400, 3800], [3096, 3812], [3397, 3793],
  [3300, 3857], [3398, 3804], [3398, 3791], [3396, 3792], [3977, 1870], [777, 2472], [2289,
  1720], [3402, 3797], [3985, 1863], [886, 1229], [3398, 3804], [3134, 3889], [3370, 3788],
  [3980, 1871], [3396, 3795], [3398, 3800], [1028, 712], [1049, 1080], [3391, 3799], [3180,
  3839], [3397, 3794], [3397, 3792], [799, 709], [1031, 709], [1061, 774], [3239, 3879],
  [2287, 763], [3401, 3794], [3402, 3801], [3974, 1865], [3390, 3802], [3400, 3793], [3977,
  1870], [3398, 3804], [3399, 3801], [3983, 1871], [3398, 3797], [1561, 2332], [3179, 3791],
  [3400, 3802], [3155, 3792], [3397, 3803], [1030, 717], [1060, 780], [3394, 3792], [3267,
  3182], [3985, 1863], [3399, 3801], [3398, 3802], [3399, 3801], [3398, 3796], [3627, 2779],
  [3269, 3182], [3398, 3796], [3263, 3878], [3293, 3135], [2282, 764], [1156, 1171], [3401,
  3800], [3398, 3796], [3393, 3792], [3975, 1868], [3393, 3807], [3112, 980], [3398, 3802],
  [1049, 1083], [3398, 3797], [3396, 3792], [1036, 708], [739, 4217], [777, 2470], [3032,
  3796], [3223, 3861], [3131, 3793], [981, 3563], [3399, 3801], [3299, 3833], [2364, 1217],
  [3396, 3792], [3116, 980], [3262, 3179], [1058, 776], [3180, 3815], [3391, 3803], [754,
  4205], [3401, 3800], [3391, 3794], [3017, 3887], [3403, 3799], [3402, 3794], [3298, 3809],
  [1064, 774], [3397, 3792], [3397, 3792], [1028, 710], [1129, 2407], [1064, 773], [439,
  2167], [3986, 1866], [3399, 3797], [3223, 3836], [1178, 1176], [3401, 3796], [2866, 989],
  [3980, 1871], [3275, 3834], [826, 996], [2417, 1484], [1142, 2420], [3015, 3839], [1034,
  707], [3398, 3800], [3396, 3792], [3389, 3803], [3114, 976], [3974, 1865], [3396, 3795],
  [3985, 1869], [354, 3613], [3400, 3798], [3156, 3840], [3977, 1861], [2367, 2651], [3983,
  1861], [1035, 717], [3399, 3797], [535, 1185], [1028, 710], [1058, 776], [3016, 3863],
  [3397, 3793], [3397, 3803], [3400, 3793], [1028, 710], [1010, 819], [3970, 3003], [2739,
  2785], [3985, 1869], [3394, 3796], [3221, 3790], [1061, 774], [3248, 3835], [3399, 3792],
  [3390, 3795], [3395, 3794], [3394, 3805], [3401, 3797], [3401, 3797], [776, 3547], [2418,
  1482], [349, 2236], [853, 772], [3986, 1866], [1029, 804], [3158, 3888], [3096, 3836],
  [3399, 3795], [3393, 3806], [3401, 3794], [3921, 2359], [3401, 3794], [3098, 3884], [3975,
  1868], [1031, 715], [3264, 3181], [3401, 3800], [3399, 3795], [355, 2229], [1039, 711],
  [1821, 1564], [3983, 1861], [3977, 1861], [3400, 3802], [3400, 3793], [3393, 3805], [2283,
  761], [1031, 714], [1036, 706], [3397, 3792], [1048, 1086], [3267, 3176], [1038, 713],
  [1038, 707], [2859, 990], [3401, 3794], [4266, 848], [4259, 851]
];

export const HERO_VENDYS: DashboardVendy[] = SHOP_POINTS.map(([x, y], i) => ({
  id: 900000 + i,
  x,
  y,
  name: null,
  outOfStock: false,
}));

// [label, x, y] — the label is the RustMaps name, drawn in full.
const ROCK_POINTS: [string, number, number][] = [
  ["Medium God Rock", 3133, 3233],
  ["Tiny God Rock", 3024, 4063],
  ["Medium God Rock", 511, 3047],
  ["Large God Rock", 2114, 1527],
  ["Large God Rock", 2611, 2384],
  ["Tiny God Rock", 3946, 2894],
  ["Tiny God Rock", 3184, 2037],
  ["Large God Rock", 2224, 3470],
  ["Tiny God Rock", 2131, 3223],
  ["Medium God Rock", 2764, 2514],
  ["Tiny God Rock", 518, 2066],
  ["Tiny God Rock", 2062, 2434],
  ["Tiny God Rock", 2688, 2306],
  ["Medium God Rock", 2908, 2443],
  ["Tiny God Rock", 1098, 514],
  ["Tiny God Rock", 2087, 2562],
  ["Tiny God Rock", 2404, 1621],
  ["Large God Rock", 1186, 1137],
  ["Tiny God Rock", 1135, 1223],
  ["Tiny God Rock", 3965, 3001],
  ["Medium God Rock", 456, 1546],
  ["Tiny God Rock", 761, 1134],
  ["Tiny God Rock", 4084, 1166],
  ["Large God Rock", 1969, 1120],
  ["Tiny God Rock", 3116, 926],
  ["Tiny God Rock", 4097, 1379],
  ["Tiny God Rock", 3394, 1293],
  ["Tiny God Rock", 1895, 985],
  ["Tiny God Rock", 4152, 1281],
  ["Tiny God Rock", 4096, 1651],
  ["Tiny God Rock", 3510, 1157],
  ["Tiny God Rock", 1704, 764],
  ["Tiny God Rock", 3560, 1037],
  ["Tiny God Rock", 2050, 1091],
];

export const HERO_ROCKS: RustmapsMonument[] = ROCK_POINTS.map(([label, x, y]) => ({
  kind: "godrock" as const,
  label,
  x,
  y,
}));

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

export const HERO_HELI = { x: 3150, y: 2450 };
// Where the cargo ship actually was: out in the water off the north-east
// corner, far enough from the coast that its label clears everything.
export const HERO_CARGO = { x: 4304, y: 3964 };

// An invented tracked group. Groups are named after the grid cell they were
// pinned in, so the label is derived rather than typed.
export const HERO_GROUP = { x: 3860, y: 2620, online: 4, total: 6 };

// Two real player shops, one quoted by the hero's "New Vending Machine" alert
// and one by the !find answer in the demo section. Both are single machines out
// on the map rather than a safe-zone row, which is what those two lines claim.
const HERO_SHOP = { x: 2739, y: 2785 };
const HERO_FIND_SHOP = { x: 2367, y: 2651 };

// The rest of the wipe fingerprint the pull carried (seed:size:wipeTime). The
// demo section's !wipe reply quotes it, so the page answers with the map it is
// actually showing.
export const HERO_SEED = 1386378474;
export const HERO_WIPE_DAYS = 29;

const at = (p: { x: number; y: number }) => gridRef(p.x, p.y, HERO_META.mapSize);

// Each teammate's cell, keyed by name, for the roster panel in the demo
// section. Same derivation as HERO_GRID: move a marker on the map and the panel
// follows it.
export const HERO_TEAM_GRID: Record<string, string> = Object.fromEntries(
  HERO_TEAM.map((m) => [m.name, at(m)]),
);

// Grid cells the hero copy quotes. Reading them back off the markers is what
// keeps the ticker honest when a marker moves.
export const HERO_GRID = {
  heli: at(HERO_HELI),
  cargo: at(HERO_CARGO),
  group: at(HERO_GROUP),
  mira: at(HERO_TEAM[1]),
  shop: at(HERO_SHOP),
  findShop: at(HERO_FIND_SHOP),
};
