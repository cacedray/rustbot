// Tiny FIFO ring buffer of recently-sent chat lines with one-shot "consume" matching.
//
// Why this exists: the bot logs into Rust+ using the owner's Steam credentials, so in
// team chat the bot's own outgoing lines AND the owner's typed messages arrive with the
// SAME steamId. To label Discord mirrors correctly we can't go by steamId — instead we
// remember every line the bot sends and, when a line echoes back, consume the match:
//   - matches a remembered Discord relay  -> it's an echo, don't mirror it back
//   - matches a remembered bot line        -> it's a bot reply/alert -> label "BOT"
//   - matches nothing                       -> a real player typed it -> use their name
// consume() removes only the first match so repeated identical lines each pair up once.

class RecentMessages {
	constructor(cap = 50) {
		this.cap = cap;
		this.items = [];
	}

	remember(line) {
		this.items.push(line);
		if (this.items.length > this.cap) this.items.shift();
	}

	// True (and removes the first occurrence) if `line` was recently remembered.
	consume(line) {
		const idx = this.items.indexOf(line);
		if (idx === -1) return false;
		this.items.splice(idx, 1);
		return true;
	}
}

module.exports = { RecentMessages };
