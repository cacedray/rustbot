// Monument token -> display name for the live map. The Rust+ getMap response
// labels monuments with localization tokens; this is the common set (community
// knowledge — new monuments fall back to prettified tokens automatically).

const NAMES: Record<string, string> = {
  airfield_display_name: "Airfield",
  // Not a *_display_name token, so the prettifier had nothing to split on and
  // drew it as "Apartmentcomplex".
  apartmentcomplex: "Apartment Complex",
  bandit_camp: "Bandit Camp",
  dome_monument_name: "The Dome",
  excavator: "Giant Excavator",
  fishing_village_display_name: "Fishing Village",
  gas_station: "Gas Station",
  harbor_display_name: "Harbor",
  harbor_2_display_name: "Harbor",
  junkyard_display_name: "Junkyard",
  large_barn_display_name: "Large Barn",
  large_fishing_village_display_name: "Large Fishing Village",
  large_oil_rig: "Large Oil Rig",
  launchsite: "Launch Site",
  launch_site: "Launch Site",
  lighthouse_display_name: "Lighthouse",
  military_tunnels_display_name: "Military Tunnels",
  mining_outpost_display_name: "Mining Outpost",
  mining_quarry_hqm_display_name: "HQM Quarry",
  mining_quarry_stone_display_name: "Stone Quarry",
  mining_quarry_sulfur_display_name: "Sulfur Quarry",
  missile_silo_monument: "Missile Silo",
  oil_rig_small: "Small Oil Rig",
  outpost: "Outpost",
  power_plant_display_name: "Power Plant",
  ranch_display_name: "Ranch",
  satellite_dish_display_name: "Satellite Dish",
  sewer_display_name: "Sewer Branch",
  stables_a: "Ranch",
  stables_b: "Large Barn",
  supermarket: "Supermarket",
  swamp_c: "Abandoned Cabins",
  train_yard_display_name: "Train Yard",
  underwater_lab: "Underwater Lab",
  water_treatment_plant_display_name: "Water Treatment",
  arctic_base_a: "Arctic Research Base",
  ferryterminal: "Ferry Terminal",
  AbandonedMilitaryBase: "Abandoned Military Base",
};

// Not worth a label on the map (tunnel entrances repeat per grid, substations
// are noise).
const HIDDEN = new Set([
  "train_tunnel_display_name",
  "train_tunnel_link_display_name",
  "DungeonBase",
  "substation",
]);

// Underwater labs arrive with raw asset/prefab-ish tokens, not a clean
// localization key, so their label is hard-coded (the prettifier would render
// the asset path). They still get one — same "name under the icon" treatment
// as every other monument.
export const UNDERWATER_LAB_NAME = "Underwater Lab";

export const isUnderwaterLab = (token: string): boolean =>
  token.toLowerCase().includes("underwater_lab");

// Any other asset-path token is noise the prettifier would mangle — hide it.
const looksLikeAssetPath = (token: string): boolean =>
  token.includes("/") || token.includes(".prefab");

export const isHiddenMonument = (token: string): boolean =>
  HIDDEN.has(token) || (looksLikeAssetPath(token) && !isUnderwaterLab(token));

export const monumentName = (token: string): string => {
  // hasOwnProperty + typeof, not a bare NAMES[token]. Monument tokens come from
  // the game server's getMap response, so a modded server can send anything —
  // and a plain object literal answers "constructor", "__proto__" or "toString"
  // from its prototype. Those lookups returned FUNCTIONS, which are truthy, so
  // this returned a function that React then tried to render as a child. That
  // white-screened the whole dashboard for anyone who paired such a server.
  const safeToken = typeof token === "string" ? token : "";
  const known = Object.prototype.hasOwnProperty.call(NAMES, safeToken)
    ? NAMES[safeToken]
    : undefined;
  if (typeof known === "string" && known) return known;
  // "water_well_display_name" -> "Water Well"
  return safeToken
    .replace(/_display_name$/, "")
    .replace(/_monument.*$/, "")
    .split("_")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
};
