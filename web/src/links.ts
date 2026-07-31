// External destinations, in one place. Both of these were declared separately in
// every file that linked to them, so a moved invite meant hunting for copies.

/** The public community server: support, announcements, downtime notices. */
export const DISCORD_COMMUNITY_URL =
  import.meta.env.VITE_DISCORD_COMMUNITY_URL || "https://discord.gg/pFKrcQkKE2";

// OAuth2 invite for the shared Rust+ Discord bot — this is the OTHER Discord
// link, and the two are easy to mix up: this one adds the bot to YOUR server,
// the one above joins ours. The client id is public; override it via
// VITE_DISCORD_INVITE_URL if the bot application ever changes.
// Permissions 68608 = View Channels + Send Messages + Read Message History.
export const DISCORD_BOT_INVITE_URL =
  import.meta.env.VITE_DISCORD_INVITE_URL ||
  "https://discord.com/api/oauth2/authorize?client_id=1357714226818453707&scope=bot&permissions=68608";
