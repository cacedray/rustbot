// The page's side of worldWorker.js: one promise per question. Questions asked before the map is read wait for it.
export function createWorldClient({ onProgress, onReady, onError }) {
	// Written out in full so Vite sees it and bundles the worker; a plain browser loads it as a module worker too.
	const worker = new Worker(new URL("./worldWorker.js", import.meta.url), { type: "module" });
	let seq = 0, url = null;
	const waiting = new Map();
	worker.onmessage = (e) => {
		const m = e.data;
		if (m.type === "progress") { onProgress(m.loaded, m.total); return; }
		if (m.type === "ready") { onReady(m); return; }
		if (m.type === "error") { onError(m.error); return; }
		const w = waiting.get(m.id); if (!w) return;
		waiting.delete(m.id);
		if (m.error) w.reject(new Error(m.error)); else w.resolve(m.result);
	};
	worker.onerror = (e) => onError(String(e.message || "map worker failed"));
	const call = (op, args) => new Promise((resolve, reject) => { const id = ++seq; waiting.set(id, { resolve, reject }); worker.postMessage({ id, op, ...args }); });
	return {
		load(levelUrl) { if (levelUrl === url) return false; url = levelUrl; worker.postMessage({ op: "load", url: levelUrl }); return true; },
		get url() { return url; },
		patch: (x, z, half, stride) => call("patch", { x, z, half, stride }),
		ring: (x, z, half, stride, cut, hole) => call("ring", { x, z, half, stride, cut, hole }),
		prefabsNear: (x, z, r, limit) => call("prefabsNear", { x, z, r, limit }),
		biomeAt: (x, z) => call("biomeAt", { x, z }),
		heightAt: (x, z) => call("heightAt", { x, z }),
		dispose() { worker.terminate(); for (const w of waiting.values()) w.reject(new Error("viewer disposed")); waiting.clear(); },
	};
}
