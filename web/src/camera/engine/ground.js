// What the map says about the ground anywhere, for models that need it (layers.js): the rim of a frozen lake and
// the edge of a runway fade into the ground, snow or grass lies on top of a rock, a cliff takes the colour of the
// biome it stands in. The game reads all of this from the terrain; here it comes from the same map file terrain.js
// draws, so a model and the ground under it meet without a seam. Three things, each asked for only once a model
// needs it, each built once per map; until one is here the models simply do without:
//  - colour: the map's eight ground weights as two textures over the whole map (one texel every few metres, asked
//    from the map worker), and the game's eight ground textures as ONE array texture: three texture units in all,
//    where terrain.js's eight separate textures would leave a model's material none to spare
//  - heights: how high the ground is, every second cell of the map's own grid like the reference viewer, for the few
//    rocks that fade into the ground by how far above it a point is
//  - biome: which of the five biomes is strongest, on a coarse grid. The worker only answers that one point at a
//    time, so the grid is asked for point by point, a batch at a time; between the points the texture blends.
import * as THREE from "three";

const PALETTE = [0x6b5137, 0xe9eef2, 0xc7b182, 0x6f6a63, 0x56703a, 0x3c5228, 0x77736b, 0x86796a]; // the flat colours terrain.js falls back to, same order
const TEXEL = 4; // metres per texel of the weights
const HEIGHT_CELLS = 2; // map cells per texel of the heights
const BIOME_GRID = 96; // points per side of the biome grid (about 47 m apart on a 4500 m map)
const BIOMES = ["arid", "temperate", "tundra", "arctic"]; // a texture channel each; jungle is what they leave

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
// The ground's height under a point. Blended by hand between the four texels around it: a float texture cannot be
// relied on to do that itself.
uniform highp sampler2D uGroundHeight;
uniform vec4 uGroundHeightMap;
uniform float uGroundHeightOn;
float rustGroundHeight(vec3 wp) {
	vec2 p = clamp((vec2(wp.x, -wp.z) - uGroundHeightMap.xy) * uGroundHeightMap.z, vec2(0.0), vec2(uGroundHeightMap.w - 0.001));
	ivec2 i = ivec2(floor(p)); vec2 f = fract(p);
	float a = mix(texelFetch(uGroundHeight, i, 0).r, texelFetch(uGroundHeight, i + ivec2(1, 0), 0).r, f.x);
	float b = mix(texelFetch(uGroundHeight, i + ivec2(0, 1), 0).r, texelFetch(uGroundHeight, i + ivec2(1, 1), 0).r, f.x);
	return mix(a, b, f.y);
}
`;
// For a vertex shader: the colour a biome-tinted surface is multiplied by at a point, from the five colours the
// game gives each biome (tints). Temperate until the map's biomes are here.
export const BIOME_CHUNK = `
uniform sampler2D uGroundBiome;
uniform vec4 uGroundBiomeMap;
vec3 rustBiomeTint(vec3 wp, vec3 tints[5]) {
	if (uGroundBiomeMap.y < 0.5) return tints[1];
	vec4 b = textureLod(uGroundBiome, vec2(wp.x, -wp.z) * uGroundBiomeMap.x + 0.5, 0.0);
	return b.r * tints[0] + b.g * tints[1] + b.b * tints[2] + b.a * tints[3] + max(0.0, 1.0 - b.r - b.g - b.b - b.a) * tints[4];
}
`;

export function createGround(ctx) {
	const uniforms = {
		uGroundSplatA: { value: null }, uGroundSplatB: { value: null }, uGroundLayers: { value: null },
		uGroundMap: { value: new THREE.Vector4(0, 0, 0, 0) }, // west and south edge of the weights (Rust metres), 1 / their width in metres, half a texel
		uGroundPal: { value: PALETTE.map((h) => new THREE.Color(h)) }, uGroundTex: { value: 0 }, uGroundOn: { value: 0 },
		uGroundHeight: { value: null }, uGroundHeightOn: { value: 0 },
		uGroundHeightMap: { value: new THREE.Vector4(0, 0, 0, 0) }, // west and south edge of the heights, texels per metre, texels per side less one
		uGroundBiome: { value: null }, uGroundBiomeMap: { value: new THREE.Vector4(0, 0, 0, 0) }, // 1 / the map's width in metres, 1 once the biomes are here
	};
	const wanted = { colour: false, heights: false, biome: false }, builtFor = { colour: null, heights: null, biome: null };
	let layersAsked = false, envP = null, gridP = null, gridUrl = null;
	const stale = (url) => ctx.disposed || ctx.worldClient.url !== url;
	const fail = (part, what, e) => { if (!ctx.disposed) { builtFor[part] = null; ctx.stats.err = `ground ${what}: ` + String(e.message || e).slice(0, 100); } };
	const data = (d, n, format, type, filter) => { const t = new THREE.DataTexture(d, n, n, format, type); t.magFilter = t.minFilter = filter; t.needsUpdate = true; return t; };
	const swap = (name, tex) => { if (uniforms[name].value) uniforms[name].value.dispose(); uniforms[name].value = tex; };
	// The asset store's description of the world (terrain layers, biome colours): fetched once.
	const env = () => { if (!envP) { envP = ctx.assets.loadManifest().then((m) => ctx.assets.fetchJson(m.environment)); envP.catch(() => { envP = null; }); } return envP; }; // (a failed download is tried again next time)
	// How fine the map's own grid is and how wide the map: one tiny question per map, shared by the three builds.
	const grid = (url) => { if (gridUrl !== url) { gridUrl = url; gridP = ctx.worldClient.patch(0, 0, 1, 1).then((p) => ({ step: p.header[2], size: p.header[4] })); } return gridP; };

	async function loadLayers() {
		if (!ctx.Q.terrainTex) return; // flat colours, like the ground itself on a CPU renderer
		try {
			const t = await ctx.assets.loadTexture((await env()).terrain[0].arrays.albedoHeight);
			if (ctx.disposed) { t.dispose(); return; }
			t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4; t.needsUpdate = true;
			uniforms.uGroundLayers.value = t; uniforms.uGroundTex.value = 1; ctx.invalidate();
		} catch (e) { ctx.stats.err = "ground textures: " + String(e.message || e).slice(0, 100); }
	}
	const build = {
		async colour(url) {
			try {
				const { step, size } = await grid(url);
				const p = await ctx.worldClient.patch(0, 0, size / 2, Math.max(1, Math.round(TEXEL / step)));
				if (stale(url)) return;
				const x0 = p.header[0], z0 = p.header[1], cell = p.header[2], n = p.header[3], s = p.splat;
				const a = new Uint8Array(n * n * 4), b = new Uint8Array(n * n * 4);
				for (let o = 0, i = 0, j = 0; o < n * n; o++, i += 8, j += 4) {
					a[j] = s[i]; a[j + 1] = s[i + 1]; a[j + 2] = s[i + 2]; a[j + 3] = s[i + 3];
					b[j] = s[i + 4]; b[j + 1] = s[i + 5]; b[j + 2] = s[i + 6]; b[j + 3] = s[i + 7];
				}
				swap("uGroundSplatA", data(a, n, THREE.RGBAFormat, THREE.UnsignedByteType, THREE.LinearFilter)); swap("uGroundSplatB", data(b, n, THREE.RGBAFormat, THREE.UnsignedByteType, THREE.LinearFilter));
				uniforms.uGroundMap.value.set(x0, z0, 1 / (cell * n), 0.5 / n);
				uniforms.uGroundOn.value = 1; ctx.invalidate();
			} catch (e) { fail("colour", "weights", e); }
		},
		// The worker's heights, as they come (metres, one float each), straight into a texture.
		async heights(url) {
			try {
				const p = await ctx.worldClient.patch(0, 0, (await grid(url)).size / 2, HEIGHT_CELLS);
				if (stale(url)) return;
				swap("uGroundHeight", data(p.heights, p.header[3], THREE.RedFormat, THREE.FloatType, THREE.NearestFilter));
				uniforms.uGroundHeightMap.value.set(p.header[0], p.header[1], 1 / p.header[2], p.header[3] - 1);
				uniforms.uGroundHeightOn.value = 1; ctx.invalidate();
			} catch (e) { fail("heights", "heights", e); }
		},
		async biome(url) {
			try {
				const { size } = await grid(url), N = BIOME_GRID, d = new Uint8Array(N * N * 4), at = (i) => -size / 2 + ((i + 0.5) / N) * size;
				for (let start = 0; start < N * N; start += 1024) { // a batch at a time, so the questions never pile up in front of the ground's own
					const asked = [];
					for (let o = start; o < Math.min(N * N, start + 1024); o++) asked.push(ctx.worldClient.biomeAt(at(o % N), at(Math.floor(o / N))));
					const got = await Promise.all(asked);
					if (stale(url)) return;
					got.forEach((g, k) => { const c = BIOMES.indexOf(g.biome); if (c >= 0) d[(start + k) * 4 + c] = 255; });
				}
				swap("uGroundBiome", data(d, N, THREE.RGBAFormat, THREE.UnsignedByteType, THREE.LinearFilter));
				uniforms.uGroundBiomeMap.value.set(1 / size, 1, 0, 0); ctx.invalidate();
			} catch (e) { fail("biome", "biomes", e); }
		},
	};
	function drop(part) {
		if (part === "colour") { uniforms.uGroundOn.value = 0; swap("uGroundSplatA", null); swap("uGroundSplatB", null); }
		if (part === "heights") { uniforms.uGroundHeightOn.value = 0; swap("uGroundHeight", null); }
		if (part === "biome") { uniforms.uGroundBiomeMap.value.set(0, 0, 0, 0); swap("uGroundBiome", null); }
	}
	// Called whenever a model that needs the ground turns up, and when the map changes.
	function refresh() {
		const url = ctx.worldClient && ctx.worldClient.url;
		if (ctx.disposed || !url) return;
		for (const part of Object.keys(wanted)) {
			if (!wanted[part] || builtFor[part] === url) continue;
			if (builtFor[part]) drop(part); // another map: what was built is wrong for this one
			builtFor[part] = url; build[part](url);
		}
		if (wanted.colour && !layersAsked) { layersAsked = true; loadLayers(); }
	}
	// part: "colour" (the default), "heights" or "biome".
	function need(part = "colour") { wanted[part] = true; refresh(); }
	// The five colours (arid, temperate, tundra, arctic, jungle) the game tints ground layer number splat with: a
	// biome-tinted model is multiplied by them. White when the asset store cannot say.
	async function tints(splat) {
		try { const s = (await env()).terrain[0].config.Splats[splat]; return ["Arid", "Temperate", "Tundra", "Arctic", "Jungle"].map((b) => new THREE.Vector3(...s[`${b}Color`].slice(0, 3))); }
		catch { return [0, 1, 2, 3, 4].map(() => new THREE.Vector3(1, 1, 1)); }
	}
	function dispose() { for (const part of Object.keys(wanted)) drop(part); swap("uGroundLayers", null); }
	return { uniforms, need, refresh, tints, dispose };
}
