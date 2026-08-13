import { useAdminData } from "./AdminData";

// Per GAME SERVER: the 5-sockets-per-source-IP ceiling every bot on this host
// shares, with who is using it. The people column names the USERS whose bots
// are running there (owners), not the bot names — "who is on this server" is
// the question an admin actually asks here.

const Servers = () => {
  const { overview, runtime } = useAdminData();
  const servers = runtime?.servers ?? [];
  const fullCount = servers.filter((s) => s.atCeiling).length;

  const ownersOf = (serverKey: string): string => {
    const botIds = (runtime?.bots ?? [])
      .filter((b) => b.server === serverKey)
      .map((b) => b.botId);
    const owners = new Set<string>();
    for (const id of botIds) {
      const bot = overview?.bots.find((b) => b.id === id);
      if (bot) owners.add(bot.ownerName);
    }
    return owners.size ? [...owners].join(", ") : "—";
  };

  // The runtime name is null until a bot's first getInfo lands (and for a
  // latched pairing it can stay null for a long time), but the persisted bot
  // doc usually still knows the name from a previous run — same join as
  // ownersOf. "undefined" is skipped defensively: old node-bot versions
  // persisted that literal into some docs.
  const nameOf = (s: { serverKey: string; serverName: string | null }): string => {
    if (s.serverName) return s.serverName;
    const botIds = (runtime?.bots ?? [])
      .filter((b) => b.server === s.serverKey)
      .map((b) => b.botId);
    for (const id of botIds) {
      const doc = overview?.bots.find((b) => b.id === id);
      if (doc?.name && doc.name !== "undefined") return doc.name;
    }
    return "(unnamed)";
  };

  return (
    <section className="panel">
      <div className="panel-head">
        <h2 className="panel-title">Game servers · Rust+ connection slots</h2>
        <span className="panel-meta">
          {runtime ? `${servers.length} servers · ${fullCount} at capacity` : "—"}
        </span>
      </div>
      {!runtime ? (
        <p className="empty-note">node-bot runtime unreachable.</p>
      ) : servers.length === 0 ? (
        <p className="empty-note">No bots are running on any server right now.</p>
      ) : (
        <table className="data-table dense">
          <thead>
            <tr>
              <th>server</th>
              <th>address</th>
              <th className="num">slots</th>
              <th>users</th>
              <th className="num">running</th>
              <th className="num">tok/min</th>
              <th className="num">calls/min</th>
            </tr>
          </thead>
          <tbody>
            {servers.map((s) => (
              <tr key={s.serverKey}>
                <td>{nameOf(s)}</td>
                <td className="admin-path">{s.serverKey}</td>
                <td className="num">
                  <span className={`admin-slot${s.atCeiling ? " full" : ""}`}>
                    {s.connections}/{s.maxConnectionsPerIp}
                    {s.atCeiling ? " FULL" : ""}
                  </span>
                </td>
                <td title={ownersOf(s.serverKey)}>{ownersOf(s.serverKey)}</td>
                <td className="num">{s.connections}</td>
                <td className="num">{s.tokensPerMin}</td>
                <td className="num">{s.callsPerMin}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="admin-note">
        a Rust server accepts 5 concurrent Rust+ sockets per source IP and refuses the 6th —
        every bot here shares one egress IP, so a FULL server refuses the next bot for everyone
      </p>
    </section>
  );
};

export default Servers;
