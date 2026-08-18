// Cold-start team-chat lines. "Rustbot started!" is the permanent greeting;
// the auth note is temporary until teams know the command gate. Drop the
// second line (and this comment) when that is no longer needed.
//
// Pure so the 128-char ASCII cap is pinned without a socket.

const STARTED = "Rustbot started!";
const AUTH_NOTE =
	"Track and smart devices now need auth. Permanently add a teammate with !trust or !admin, or as a friend on the dashboard.";

function startupChatLines() {
	return [STARTED, AUTH_NOTE];
}

module.exports = { startupChatLines, STARTED, AUTH_NOTE };
