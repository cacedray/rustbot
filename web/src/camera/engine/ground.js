// The ground's colour anywhere on the map, for models that fade into it (layers.js): the rim of a frozen lake, the
// edge of a runway, the snow lying on a rock. The game blends such a surface into the terrain under it; here it is
// blended into the same picture terrain.js paints, so the two meet without a seam.
//  - the map's eight ground weights as two textures over the whole map (one texel every few metres, asked from the
//    map worker once per map), and the game's eight ground textures as ONE array texture: three texture units in all,
//    where terrain.js's eight separate textures would leave a model's material none to spare
//  - nothing is asked for until a model needs it; until it is here the models simply do not blend
import * as THREE from "three";

const PALETTE = [0x6b5137, 0xe9eef2, 0xc7b182, 0x6f6a63, 0x56703a, 0x3c5228, 0x77736b, 0x86796a]; // the flat colours terrain.js falls back to, same order
const TEXEL = 4; // metres per texel of the weights

// What a material's fragment shader needs to read the ground. rustGround() mixes the layers exactly the way
// terrain.js does (near and far tiling, weights as they are); alpha is the layers' height, which the game uses to
// break up a blend edge. It is only called where a surface really blends, inside a branch, where a shader cannot
// work out how fast a position changes across the screen: dx and dy (dFdx and dFdy of wp.xz) come from outside.
export const GROUND_CHUNK = `
uniform sampler2D uGroundSplatA;
uniform sampler2D uGroundSplatB;
uniform highp sampler2DArray uGroundLayers;
uniform vec4 uGroundMap;
uniform vec3 uGroundPal[8];
uniform float uGroundTex;
uniform float uGroundOn;
vec4 rustGround(vec3 wp, vec2 dx, vec2 dy) {
	vec2 at = (vec2(wp.x, -wp.z) - uGroundMap.xy) * uGroundMap.z + uGroundMap.w;
	vec4 sa = textureLod(uGroundSplatA, at, 0.0);
	vec4 sb = textureLod(uGroundSplatB, at, 0.0);
	vec2 uvN = wp.xz * 0.11; vec2 uvF = wp.xz * 0.013;
	float nearK = clamp(1.0 - distance(wp, cameraPosition) / 70.0, 0.0, 1.0);
	vec4 acc = vec4(0.0); float tot = 0.0;
	for (int i = 0; i < 8; i++) {
		float w = i < 4 ? sa[i] : sb[i - 4];
		if (w < 0.004) continue;
		vec4 c = vec4(uGroundPal[i], 0.5);
		if (uGroundTex > 0.5) {
			c = textureGrad(uGroundLayers, vec3(uvF, float(i)), dx * 0.013, dy * 0.013);
			if (nearK > 0.0) c = mix(c, textureGrad(uGroundLayers, vec3(uvN, float(i)), dx * 0.11, dy * 0.11), nearK);
		}
		acc += c * w; tot += w;
	}
	return acc / max(tot, 0.001);
}
`;

export function createGround(ctx) {
	const uniforms = {
		uGroundSplatA: { value: null }, uGroundSplatB: { value: null }, uGroundLayers: { value: null },
		uGroundMap: { value: new THREE.Vector4(0, 0, 0, 0) }, // west and south edge of the weights (Rust metres), 1 / their width in metres, half a texel
		uGroundPal: { value: PALETTE.map((h) => new THREE.Color(h)) }, uGroundTex: { value: 0 }, uGroundOn: { value: 0 },
	};
	let needed = false, builtFor = null, layersAsked = false;

	async function loadLayers() {
		if (!ctx.Q.terrainTex) return; // flat colours, like the ground itself on a CPU renderer
		try {
			const m = await ctx.assets.loadManifest(), env = await ctx.assets.fetchJson(m.environment);
			const t = await ctx.assets.loadTexture(env.terrain[0].arrays.albedoHeight);
			if (ctx.disposed) { t.dispose(); return; }
			t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4; t.needsUpdate = true;
			uniforms.uGroundLayers.value = t; uniforms.uGroundTex.value = 1; ctx.invalidate();
		} catch (e) { ctx.stats.err = "ground textures: " + String(e.message || e).slice(0, 100); }
	}
	async function build(url) {
		try {
			// the first, tiny question only finds out how fine the map's own grid is
			const probe = await ctx.worldClient.patch(0, 0, 1, 1), step = probe.header[2], size = probe.header[4];
			const p = await ctx.worldClient.patch(0, 0, size / 2, Math.max(1, Math.round(TEXEL / step)));
			if (ctx.disposed || ctx.worldClient.url !== url) return;
			const x0 = p.header[0], z0 = p.header[1], cell = p.header[2], n = p.header[3], s = p.splat;
			const a = new Uint8Array(n * n * 4), b = new Uint8Array(n * n * 4);
			for (let o = 0, i = 0, j = 0; o < n * n; o++, i += 8, j += 4) {
				a[j] = s[i]; a[j + 1] = s[i + 1]; a[j + 2] = s[i + 2]; a[j + 3] = s[i + 3];
				b[j] = s[i + 4]; b[j + 1] = s[i + 5]; b[j + 2] = s[i + 6]; b[j + 3] = s[i + 7];
			}
			const tex = (d) => { const t = new THREE.DataTexture(d, n, n, THREE.RGBAFormat, THREE.UnsignedByteType); t.magFilter = t.minFilter = THREE.LinearFilter; t.needsUpdate = true; return t; };
			drop();
			uniforms.uGroundSplatA.value = tex(a); uniforms.uGroundSplatB.value = tex(b);
			uniforms.uGroundMap.value.set(x0, z0, 1 / (cell * n), 0.5 / n);
			uniforms.uGroundOn.value = 1; ctx.invalidate();
		} catch (e) { if (!ctx.disposed) { builtFor = null; ctx.stats.err = "ground weights: " + String(e.message || e).slice(0, 100); } }
	}
	function drop() {
		uniforms.uGroundOn.value = 0;
		for (const k of ["uGroundSplatA", "uGroundSplatB"]) { if (uniforms[k].value) uniforms[k].value.dispose(); uniforms[k].value = null; }
	}
	// Called whenever a model that blends into the ground turns up, and when the map changes.
	function refresh() {
		const url = ctx.worldClient && ctx.worldClient.url;
		if (!needed || ctx.disposed || !url || url === builtFor) return;
		if (builtFor) drop(); // another map: its weights are wrong for this one
		builtFor = url; build(url);
		if (!layersAsked) { layersAsked = true; loadLayers(); }
	}
	function need() { needed = true; refresh(); }
	function dispose() { drop(); if (uniforms.uGroundLayers.value) uniforms.uGroundLayers.value.dispose(); uniforms.uGroundLayers.value = null; }
	return { uniforms, need, refresh, dispose };
}
