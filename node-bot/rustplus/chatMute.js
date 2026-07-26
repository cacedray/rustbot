// Pure "the server is refusing our chat" state machine (chatMute.test.js).
//
// Discovered live 2026-07-26 on Rustafied EU Long: some servers refuse EVERY
// Rust+ team-chat send with {error:"message_not_sent"} while the account the
// bot pairs through is offline (the moment logan logged off, every line was
// rejected for 13+ hours straight; jawa's bot on another server kept sending
// fine with identical code). The bot can't make the server accept chat — what
// it must not do is drop everything silently: nothing reached team chat, and
// because the Discord mirror rides the in-game ECHO (which a rejected send
// never produces), Discord went silent too. Nobody was told anything.
//
// This module only decides WHEN the muted state flips; RustPlusBot owns the
// side effects (one explanatory notice per transition, mirroring refused
// announcements to the bound Discord channel, an admin-log system row).
//
// Two consecutive rejections arm the mute rather than one: a lone rejection
// can be a one-off (an unsanitized edge case, a server hiccup) and shouldn't
// fire a "server is blocking the bot" alarm. Any accepted send unmutes —
// every attempt while muted doubles as the recovery probe, so no extra
// traffic is needed.

const CHAT_MUTE_AFTER_REJECTS = 2;

// State: { active: bool, rejects: consecutive count, since: ms|0 }.
// stepChatSend(state, ok, now) -> { next, event: null|"muted"|"unmuted" }
function stepChatSend(state, ok, now) {
	const prev = state || { active: false, rejects: 0, since: 0 };
	if (ok) {
		return {
			next: { active: false, rejects: 0, since: 0 },
			event: prev.active ? "unmuted" : null,
		};
	}
	const rejects = prev.rejects + 1;
	if (prev.active) {
		return { next: { active: true, rejects, since: prev.since }, event: null };
	}
	const active = rejects >= CHAT_MUTE_AFTER_REJECTS;
	return {
		next: { active, rejects, since: active ? now : 0 },
		event: active ? "muted" : null,
	};
}

module.exports = { CHAT_MUTE_AFTER_REJECTS, stepChatSend };
