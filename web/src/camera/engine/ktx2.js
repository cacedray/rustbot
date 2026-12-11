// A KTX2 texture loader whose transcoder worker is a real file instead of a blob.
//
// three builds its worker from a blob at run time. A blob worker inherits the
// page's Content-Security-Policy, and the Basis transcoder's glue code needs
// `new Function`, which the site's policy forbids: on the real site no texture
// decoded and no model drew (dev, 2026-12-11). A worker loaded from its own URL is
// governed by the policy sent with that file, so the site serves
// /basis/ktx2-worker.js (web/scripts/build-ktx2-worker.mjs writes it) with
// 'unsafe-eval' for that one file, and the page stays strict.
//
// Without a workerUrl (the spike host, which has no such policy) this is the stock
// loader.
import { FileLoader } from "three";
import { KTX2Loader } from "three/addons/loaders/KTX2Loader.js";

export function makeKtx2Loader({ transcoderPath, workerUrl }) {
	const loader = new KTX2Loader().setTranscoderPath(transcoderPath);
	if (!workerUrl) return loader;
	loader.init = function init() {
		if (!this.transcoderPending) {
			const binary = new FileLoader(this.manager);
			binary.setPath(this.transcoderPath);
			binary.setResponseType("arraybuffer");
			binary.setWithCredentials(this.withCredentials);
			this.transcoderPending = binary.loadAsync("basis_transcoder.wasm").then((wasm) => {
				this.transcoderBinary = wasm;
				this.workerPool.setWorkerCreator(() => {
					const worker = new Worker(workerUrl);
					const transcoderBinary = this.transcoderBinary.slice(0);
					worker.postMessage({ type: "init", config: this.workerConfig, transcoderBinary }, [transcoderBinary]);
					return worker;
				});
			});
		}
		return this.transcoderPending;
	};
	return loader;
}
