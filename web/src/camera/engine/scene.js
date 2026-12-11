// Renderer, quality profile, sky, sun and reflections.
//  - draws only when something changed (a still camera costs nothing between updates)
//  - sun shadows, physical sky and sky reflections
// Always full daylight: the view's hour is ignored, so the sun, sky and reflections are set once at midday and the
// reflection map is made exactly once.
import * as THREE from "three";
import { Sky } from "three/addons/objects/Sky.js";

const DEG = Math.PI / 180;
const SOFT_RE = /swiftshader|llvmpipe|software|basic render/i;
const HOUR = 12; // the fixed time of day, in the formulas the day/night version used

export function createScene(ctx) {
	const canvas = ctx.opts.canvas;
	// Decided before the renderer exists: a CPU renderer cannot afford the finer depth buffer used on a graphics card.
	const softHint = (() => {
		try {
			const c = document.createElement("canvas").getContext("webgl2"), e = c && c.getExtension("WEBGL_debug_renderer_info");
			const soft = !c || SOFT_RE.test(e ? String(c.getParameter(e.UNMASKED_RENDERER_WEBGL)) : "");
			if (c) { const lose = c.getExtension("WEBGL_lose_context"); if (lose) lose.loseContext(); } // the probe's context is not kept
			return soft;
		} catch { return true; }
	})();
	const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance", logarithmicDepthBuffer: !softHint });
	const glc = renderer.getContext();
	const dbg = glc.getExtension("WEBGL_debug_renderer_info");
	const gpuName = dbg ? String(glc.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : "unknown";
	const SOFTWARE = SOFT_RE.test(gpuName);
	// Quality profile. On a CPU renderer everything is cut to the bone so the page stays usable.
	const Q = SOFTWARE
		? { pixelRatio: 0.6, shadows: false, env: false, nearHalf: 110, midHalf: 0, farStride: 32, mapRadius: 140, mapLimit: 120, trees: 140, minInterval: 600, lodBias: 2.2, terrainTex: false }
		: { pixelRatio: Math.min(window.devicePixelRatio, 1.5), shadows: true, env: true, nearHalf: 230, midHalf: 900, farStride: 20, mapRadius: 520, mapLimit: 1400, trees: 520, minInterval: 0, lodBias: 1.0, terrainTex: true };
	renderer.setPixelRatio(Q.pixelRatio);
	renderer.outputColorSpace = THREE.SRGBColorSpace;
	renderer.toneMapping = THREE.ACESFilmicToneMapping;
	renderer.toneMappingExposure = 0.84;
	renderer.shadowMap.enabled = Q.shadows;
	renderer.shadowMap.type = THREE.PCFSoftShadowMap;

	const scene = new THREE.Scene();
	scene.fog = new THREE.Fog(0x9db4c8, 700, 5200);
	const camera = new THREE.PerspectiveCamera(65, 16 / 9, 0.1, 9000);
	const hemi = new THREE.HemisphereLight(0xcfe2ff, 0x54493a, 0.5);
	const sun = new THREE.DirectionalLight(0xfff2dd, 3);
	sun.castShadow = Q.shadows;
	sun.shadow.mapSize.set(2048, 2048);
	Object.assign(sun.shadow.camera, { left: -130, right: 130, top: 130, bottom: -130, near: 1, far: 1200 });
	sun.shadow.camera.updateProjectionMatrix();
	sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.06;
	scene.add(hemi, sun, sun.target);
	// three draws every shadow caster with one shared depth material unless the object brings its own, copies the
	// caster's cut-out settings onto it, and rebuilds its program whenever those or the kind of object (instanced,
	// skinned, batched, plain) differ from the caster before: several times every frame. Casters that are not plain
	// meshes get one of their own (freeObject frees it with the object).
	const ownDepth = (o) => { o.customDepthMaterial = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking }); return o; };

	let sizedW = 0, sizedH = 0;
	function resize(force) { const w = canvas.clientWidth, h = canvas.clientHeight; if (force || w !== sizedW || h !== sizedH) { sizedW = w; sizedH = h; renderer.setSize(w, h, false); camera.aspect = w && h ? w / h : camera.aspect; camera.updateProjectionMatrix(); ctx.invalidate(); } }

	// ---------------- sky, sun, reflections ----------------
	// The stock sky is tuned for a much lower exposure than the models want, so it is dimmed at the source.
	const dimSky = (s) => { s.material.fragmentShader = s.material.fragmentShader.replace("gl_FragColor = vec4( retColor, 1.0 );", "gl_FragColor = vec4( retColor * 0.42, 1.0 );"); return s; };
	const sky = dimSky(new Sky()); sky.scale.setScalar(8000); sky.frustumCulled = false; scene.add(sky);
	const envScene = new THREE.Scene(); const envSky = dimSky(new Sky()); envSky.scale.setScalar(8000); envScene.add(envSky);
	const pmrem = Q.env ? new THREE.PMREMGenerator(renderer) : null;
	let envRT = null;
	const sunDir = new THREE.Vector3(0, 1, 0);
	// The midday values of the old day/night cycle: sun high (light from 6:30 to 20:00, so noon is near the top), white
	// light, blue-grey haze, full-strength reflections.
	function daylight() {
		const elev = Math.sin(((HOUR - 6.5) / 13.5) * Math.PI);
		sunDir.setFromSphericalCoords(1, (90 - elev * 62) * DEG, ((HOUR - 12) / 24) * 2 * Math.PI + Math.PI);
		for (const s of [sky, envSky]) {
			const u = s.material.uniforms;
			u.turbidity.value = 3; u.rayleigh.value = 1.1; u.mieCoefficient.value = 0.004; u.mieDirectionalG.value = 0.8;
			u.sunPosition.value.copy(sunDir);
		}
		sun.intensity = 3.4; sun.color.set(0xfff2dd);
		hemi.color.set(0xcfe2ff); hemi.groundColor.set(0x54493a);
		hemi.intensity = Q.env ? 0.35 : 1.2;
		scene.fog.color.set(0xa9c1d8);
		if (pmrem) { envRT = pmrem.fromScene(envScene); scene.environment = envRT.texture; scene.environmentIntensity = 0.87; }
		ctx.invalidate();
	}
	// The shadow box follows the view, centred a little ahead of it, but only in steps of whole shadow-map texels
	// (across the light) and whole metres (along it). Moved by a fraction of a texel, every shadow edge is sampled
	// a little differently each frame, and the edges crawl and shimmer whenever the camera moves or turns.
	const fwd = new THREE.Vector3(), focus = new THREE.Vector3(), lx = new THREE.Vector3(), ly = new THREE.Vector3(), lastFocus = new THREE.Vector3(NaN, 0, 0);
	const texel = (sun.shadow.camera.right - sun.shadow.camera.left) / sun.shadow.mapSize.x;
	function aimSun() {
		camera.getWorldDirection(fwd); fwd.y = 0; if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, -1); fwd.normalize();
		focus.copy(camera.position).addScaledVector(fwd, 70);
		// the light's own axes: the same ones three's shadow camera gets from looking along sunDir with y up
		lx.crossVectors(sun.shadow.camera.up, sunDir).normalize(); ly.crossVectors(sunDir, lx);
		const x = Math.round(focus.dot(lx) / texel) * texel, y = Math.round(focus.dot(ly) / texel) * texel, z = Math.round(focus.dot(sunDir));
		focus.copy(lx).multiplyScalar(x).addScaledVector(ly, y).addScaledVector(sunDir, z);
		if (!focus.equals(lastFocus)) { lastFocus.copy(focus); ctx.stats.counts.shadowSteps++; }
		sun.target.position.copy(focus); sun.position.copy(focus).addScaledVector(sunDir, 500);
		sky.position.copy(camera.position);
	}
	daylight();

	function dispose() {
		if (envRT) envRT.dispose();
		if (pmrem) pmrem.dispose();
		for (const s of [sky, envSky]) { s.geometry.dispose(); s.material.dispose(); }
		sun.shadow.dispose(); // its shadow map is a render target of its own
		renderer.dispose();
	}
	return { renderer, scene, camera, Q, SOFTWARE, gpuName, ownDepth, resize, aimSun, dispose };
}
